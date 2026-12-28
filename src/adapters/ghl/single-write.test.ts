/** One intended CRM write reaches the provider at most once, however the attempt ends. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capability, type ExecutionRequest } from '@aion/core';
import { LiveTwentyBackend } from '../crm/live-twenty-backend.js';
import { MemorySideEffectLedger } from '../crm/memory-side-effect-ledger.js';
import type { CrmBackend, CrmBackendResult } from '../crm/types.js';
import { GhlAdapter } from './ghl-adapter.js';
import { LiveGhlBackend, type FetchLike } from './live-ghl-backend.js';

const TENANT = 'tenant-a';
const OK: CrmBackendResult = { ok: true, externalResourceId: 'r1', externalRequestId: 'q1', body: { id: 'r1' } };
const failed = (errorCode: string, retryable = false): CrmBackendResult => ({ ok: false, errorCode, errorMessage: errorCode, retryable });

/** A provider that answers from a script. The adapter under test is the real one. */
function setup(...answers: (CrmBackendResult | Error | (() => Promise<CrmBackendResult>))[]) {
  const ledger = new MemorySideEffectLedger();
  let sent = 0;
  const backend: CrmBackend = {
    name: 'scripted',
    async execute() {
      const answer = answers[sent] ?? OK;
      sent += 1;
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer() : answer;
    },
  };
  const adapter = new GhlAdapter({ sideEffects: ledger, backend, settleWaitMs: 40 });
  let n = 0;
  const run = (name = 'crm.task.create') =>
    adapter.execute({
      capability: capability(name),
      riskLevel: 'R1',
      command: {
        // Every attempt is a new execution; the caller's key is what they share.
        executionId: `exe_${(n += 1)}`,
        name,
        tenantId: TENANT,
        metadata: {},
        actor: { actorType: 'human', actorId: 'act_h' },
        payload: { contactId: 'c1', title: 'Call back', idempotencyKey: 'one-write' },
      },
    } as unknown as ExecutionRequest);
  const row = () => [...ledger.rows.values()][0];
  return { run, row, ledger, backend, adapter, sent: () => sent };
}

test('the write is on record before the provider is called', async () => {
  let during: string | undefined;
  const t = setup(async () => {
    during = t.row()?.status;
    return OK;
  });
  assert.equal((await t.run()).status, 'succeeded');
  assert.equal(during, 'pending');
  assert.equal(t.row()?.status, 'succeeded');
  assert.equal(t.row()?.externalResourceId, 'r1');
});

for (const [name, answer] of [
  ['a dropped connection', failed('GHL_AMBIGUOUS_WRITE')],
  ['a timeout', failed('GHL_AMBIGUOUS_TIMEOUT')],
  ['an unknown failure the backend calls retryable', failed('SOMETHING_NEW', true)],
  ['an exception', new Error('socket hang up')],
] as [string, CrmBackendResult | Error][]) {
  test(`after ${name}, the same write is not sent again`, async () => {
    const t = setup(answer);
    if (answer instanceof Error) await assert.rejects(t.run(), /socket hang up/);
    else {
      const first = await t.run();
      assert.equal(first.status, 'failed');
      assert.equal(first.error?.retryable, false, 'never offered for an automatic retry');
    }
    assert.equal(t.row()?.status, 'failed');
    assert.equal(t.row()?.metadata['ambiguousWrite'], true);
    assert.equal((await t.run()).error?.code, 'AMBIGUOUS_WRITE_NOT_REPLAYED');
    assert.equal(t.sent(), 1);
  });
}

for (const answer of [failed('GHL_RATE_LIMIT', true), failed('TWENTY_HTTP_429', true), failed('GHL_BAD_REQUEST')]) {
  test(`after a clear rejection (${(answer as { errorCode: string }).errorCode}), the same write may be tried again`, async () => {
    const t = setup(answer, OK);
    const first = await t.run();
    assert.equal(first.status, 'failed');
    assert.equal(first.error?.retryable, (answer as { retryable?: boolean }).retryable);
    assert.equal(t.row()?.status, 'failed');
    assert.equal((await t.run()).status, 'succeeded');
    assert.equal(t.row()?.status, 'succeeded');
    const again = await t.run();
    assert.equal((again.output as Record<string, unknown>)['idempotentReplay'], true);
    assert.equal(t.sent(), 2);
    assert.equal(t.ledger.rows.size, 1);
  });
}

test('while a write is running, the same write is refused, and answered once it is done', async () => {
  let finish!: (r: CrmBackendResult) => void;
  const t = setup(() => new Promise((resolve) => (finish = resolve)));
  const first = t.run();
  await new Promise((r) => setImmediate(r));
  assert.equal((await t.run()).error?.code, 'WRITE_NOT_SETTLED');
  finish(OK);
  assert.equal((await first).status, 'succeeded');
  assert.equal(((await t.run()).output as Record<string, unknown>)['idempotentReplay'], true);
  assert.equal(t.sent(), 1);
});

test('two identical writes at once: one is sent and both get its result', async () => {
  const t = setup(async () => {
    await new Promise((r) => setTimeout(r, 15));
    return OK;
  });
  const [a, b] = await Promise.all([t.run(), t.run()]);
  assert.deepEqual([a.status, b.status], ['succeeded', 'succeeded']);
  assert.deepEqual([a, b].map((r) => (r.output as Record<string, unknown>)['idempotentReplay']).sort(), [false, true]);
  assert.equal(t.sent(), 1);
});

test('when the outcome cannot be recorded, the write stays claimed and is not sent again', async () => {
  const t = setup(OK);
  const { settle } = t.ledger;
  t.ledger.settle = async () => {
    throw new Error('database gone');
  };
  await assert.rejects(t.run(), /database gone/);
  t.ledger.settle = settle;
  assert.equal(t.row()?.status, 'pending');
  assert.equal((await t.run()).error?.code, 'WRITE_NOT_SETTLED');
  assert.equal(t.sent(), 1);
});

test('nothing is sent when the write cannot be recorded first', async () => {
  const t = setup(OK);
  t.ledger.claim = async () => {
    throw new Error('database gone');
  };
  await assert.rejects(t.run(), /database gone/);
  assert.equal(t.sent(), 0);
});

test('a failed read claims nothing and can be repeated', async () => {
  const t = setup(failed('GHL_LIVE_ERROR', true), OK);
  const first = await t.run('crm.contact.read');
  assert.equal(first.error?.retryable, true);
  assert.equal(t.ledger.rows.size, 0);
  assert.equal((await t.run('crm.contact.read')).status, 'succeeded');
  assert.equal(t.sent(), 2);
});

// ── What the live backends report ──────────────────────────────────────────
type Reply = { status: number; body?: unknown } | Error;
const fetchOf = (...replies: Reply[]): FetchLike =>
  (async () => {
    const reply = replies.shift()!;
    if (reply instanceof Error) throw reply;
    return {
      ok: reply.status < 400,
      status: reply.status,
      headers: { get: () => null },
      json: async () => reply.body ?? {},
      text: async () => JSON.stringify(reply.body ?? {}),
    };
  }) as FetchLike;
const ghl = (...replies: Reply[]) =>
  new LiveGhlBackend({
    fetchImpl: fetchOf(...replies),
    resolveConnection: ({ tenantId }) => ({
      tenantId, locationId: 'l', apiKey: 'synthetic', apiVersion: 'v', baseUrl: 'http://synthetic.invalid', source: 'env',
    }),
  });
const twenty = (...replies: Reply[]) =>
  new LiveTwentyBackend({
    fetchImpl: fetchOf(...replies) as never,
    env: { TWENTY_API_BASE_URL: 'http://synthetic.invalid', TWENTY_API_KEY: 'synthetic-key-000' },
  });
const outcome = async (backend: CrmBackend, action: 'task.create' | 'contact.read' = 'task.create') => {
  const r = await backend.execute({ tenantId: TENANT, action, payload: { contactId: 'c1', title: 't' }, idempotencyKey: 'k' });
  return r.ok ? 'ok' : `${r.errorCode} ${r.retryable}`;
};
const dropped = new TypeError('fetch failed');
const task = { status: 201, body: { data: { createTask: { id: 'task_1' } } } };

test('a dropped connection is uncertain for a write and retryable for a read', async () => {
  assert.equal(await outcome(ghl(dropped)), 'GHL_AMBIGUOUS_WRITE false');
  assert.equal(await outcome(twenty(dropped)), 'TWENTY_AMBIGUOUS_WRITE false');
  assert.equal(await outcome(ghl(dropped), 'contact.read'), 'GHL_LIVE_ERROR true');
  assert.equal(await outcome(twenty(dropped), 'contact.read'), 'TWENTY_LIVE_ERROR true');
});

test('a server error or timeout is uncertain for a write; a rejection is not', async () => {
  for (const status of [408, 500, 502, 503, 504]) {
    assert.equal(await outcome(twenty({ status })), 'TWENTY_AMBIGUOUS_WRITE false', String(status));
    assert.equal(await outcome(ghl({ status })), 'GHL_AMBIGUOUS_TIMEOUT false', String(status));
  }
  assert.equal(await outcome(twenty({ status: 429 })), 'TWENTY_HTTP_429 true');
  assert.equal(await outcome(ghl({ status: 429 })), 'GHL_RATE_LIMIT true');
  assert.equal(await outcome(twenty({ status: 400 })), 'TWENTY_HTTP_400 false');
  assert.equal(await outcome(twenty({ status: 503 }), 'contact.read'), 'TWENTY_HTTP_503 true');
});

test('a write whose first part was accepted is uncertain when a later part fails', async () => {
  // Twenty creates the task, then links it to the contact.
  for (const second of [{ status: 400 }, { status: 429 }, dropped] as Reply[]) {
    assert.equal(await outcome(twenty(task, second)), 'TWENTY_AMBIGUOUS_WRITE false');
  }
});
