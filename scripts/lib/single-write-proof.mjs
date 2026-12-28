// Driven by scripts/single-write-proof.sh.
//   part 1  the real adapter and ledger, in separate processes, on PostgreSQL as
//           the application role. The provider is a file that counts what it got.
//   part 2  two running Runtime processes given the same request at once.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { capability, createAgentActor, createRootAuthority } from '@aion/core';
import { createDataLayer } from '@aion/data';

const { BASE, PEER, AGENT, AGENT_KEY, DATABASE_URL, MIGRATION_DATABASE_URL } = process.env;
const TENANT = 'aion-proof-synthetic';
const TASK = capability('crm.task.create');

// ── One attempt, in its own process ────────────────────────────────────────
if (process.argv[2] === 'attempt') {
  const { GhlAdapter } = await import('../../dist/adapters/ghl/ghl-adapter.js');
  const { PostgresSideEffectLedger } = await import('../../dist/adapters/crm/side-effect-ledger.js');
  const { key, mode, file, startAt } = JSON.parse(process.argv[3]);
  const data = createDataLayer({ connectionString: DATABASE_URL, ssl: false, tenantContext: () => TENANT });
  const backend = {
    name: 'counting',
    async execute() {
      appendFileSync(file, 'write\n');
      await sleep(30);
      if (mode === 'crash') process.kill(process.pid, 'SIGKILL');
      if (mode === 'dropped') return { ok: false, errorCode: 'GHL_AMBIGUOUS_WRITE', errorMessage: 'fetch failed', retryable: false };
      if (mode === 'rejected') return { ok: false, errorCode: 'GHL_RATE_LIMIT', errorMessage: '429', retryable: true };
      return { ok: true, externalResourceId: `task_${key}`, externalRequestId: 'q', body: { id: `task_${key}` } };
    },
  };
  await data.pool.query('SELECT 1');
  await sleep(Math.max(0, startAt - Date.now()));
  const result = await new GhlAdapter({ sideEffects: new PostgresSideEffectLedger(data), backend, settleWaitMs: 2000 }).execute({
    capability: TASK,
    riskLevel: 'R1',
    command: {
      executionId: `exe_${crypto.randomUUID()}`, name: 'x', tenantId: TENANT, metadata: {},
      actor: { actorType: 'human', actorId: 'act_h' },
      payload: { contactId: 'c1', title: 't', idempotencyKey: key },
    },
  });
  process.stdout.write(JSON.stringify({ status: result.status, code: result.error?.code, id: result.output?.externalResourceId }));
  await data.close();
  process.exit(0);
}

const self = fileURLToPath(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'single-write-'));
const stamp = `${process.pid}-${Date.now()}`;
const db = createDataLayer({ connectionString: MIGRATION_DATABASE_URL, applicationName: 'single-write-proof', ssl: false });
const sql = async (text, params = []) => (await db.pool.query(text, params)).rows;
let failures = 0;
let n = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`[PASS] ${label}`);
  } catch (err) {
    failures += 1;
    console.log(`[FAIL] ${label}: ${String(err.message).split('\n')[0].slice(0, 300)}`);
  }
}
function intended() {
  const key = `single-write-${stamp}-${(n += 1)}`;
  const file = join(dir, String(n));
  writeFileSync(file, '');
  return {
    sent: () => readFileSync(file, 'utf8').split('\n').filter(Boolean).length,
    row: async () => (await sql('SELECT status, metadata FROM external_side_effects WHERE idempotency_key = $1', [key]))[0],
    attempt: (mode = 'ok', startAt = 0) =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, [self, 'attempt', JSON.stringify({ key, mode, file, startAt })], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', () => resolve(out ? JSON.parse(out) : { status: 'killed' }));
      }),
  };
}

await check('six processes make the same write at once: one is sent, all get its result', async () => {
  for (let round = 0; round < 4; round += 1) {
    const w = intended();
    const startAt = Date.now() + 1500;
    const results = await Promise.all(Array.from({ length: 6 }, () => w.attempt('ok', startAt)));
    assert.equal(w.sent(), 1);
    assert.deepEqual([...new Set(results.map((r) => r.status))], ['succeeded'], JSON.stringify(results));
    assert.equal(new Set(results.map((r) => r.id)).size, 1);
  }
});
await check('a dropped connection: the next attempt is refused, nothing is sent again', async () => {
  const w = intended();
  assert.equal((await w.attempt('dropped')).code, 'GHL_AMBIGUOUS_WRITE');
  assert.equal((await w.attempt()).code, 'AMBIGUOUS_WRITE_NOT_REPLAYED');
  assert.equal(w.sent(), 1);
});
await check('the process is killed during the write: the claim survives and nothing is sent again', async () => {
  const w = intended();
  assert.equal((await w.attempt('crash')).status, 'killed');
  assert.equal((await w.row()).status, 'pending');
  assert.equal((await w.attempt()).code, 'WRITE_NOT_SETTLED');
  assert.equal(w.sent(), 1);
});
await check('a clear rejection: the write can be tried again, by one process only', async () => {
  const w = intended();
  assert.equal((await w.attempt('rejected')).code, 'GHL_RATE_LIMIT');
  const startAt = Date.now() + 1500;
  await Promise.all(Array.from({ length: 5 }, () => w.attempt('ok', startAt)));
  assert.equal(w.sent(), 2);
  assert.equal((await w.row()).status, 'succeeded');
});

const agent = {
  ...createAgentActor({
    name: 'Proof agent', purpose: 'proof', owner: 'proof@example.com', domain: 'revenue', role: 'copilot',
    tenantId: TENANT, actionTier: 'execute', permissions: [TASK], maxRiskLevel: 'R3', policyVersion: 'proof',
    executionEvidence: 'executions', revocationState: 'active', environment: 'staging',
  }),
  actorId: AGENT,
  delegatedAuthority: createRootAuthority({
    subject: { kind: 'human', ref: 'proof@example.com' }, tenantId: TENANT, grantReason: 'proof', capabilities: [TASK], dataScopes: [],
  }),
};
await db.actors.save(agent);
async function call(path, body, base) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { authorization: `Bearer ${AGENT_KEY}`, 'content-type': 'application/json', 'x-aion-tenant-id': TENANT },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const started = async (like) =>
  (await sql("SELECT 1 FROM events e JOIN runs r ON r.run_id = e.run_id WHERE r.request_id LIKE $1 AND e.event_type = 'execution.started'", [like])).length;

await check('one request sent to two Runtime processes at once: one run, 60 rounds', async () => {
  for (let round = 0; round < 60; round += 1) {
    const requestId = `req_single_${stamp}_${round}`;
    const body = { name: 'Proof', actor: agent, serviceKey: `${TASK}@1`, requestId, payload: { contactId: 'c1', title: 't' } };
    const replies = await Promise.all([BASE, PEER, BASE, PEER].map((base) => call('/v1/commands', body, base)));
    assert.equal(new Set(replies.map((r) => r.body.run?.runId)).size, 1, JSON.stringify(replies).slice(0, 300));
    for (const r of replies) assert.ok(['completed', 'in_progress'].includes(r.body.status), JSON.stringify(r.body).slice(0, 300));
    assert.equal((await sql('SELECT 1 FROM runs WHERE request_id = $1', [requestId])).length, 1);
    assert.equal(await started(requestId), 1);
  }
});
await check('one mission launch sent to two Runtime processes at once: its steps run once, 30 rounds', async () => {
  for (let round = 0; round < 30; round += 1) {
    const requestIdPrefix = `single_${stamp}_${round}`;
    const step = (name) => ({ name, capability: TASK, riskLevel: 'R1' });
    const body = {
      actor: agent, requestIdPrefix,
      mission: { name: 'Proof', owner: 'proof', objective: 'proof' },
      workflow: { name: 'Two tasks', steps: [step('a'), step('b')] },
      stepPayloads: { a: { contactId: 'c1', title: 'a' }, b: { contactId: 'c1', title: 'b' } },
    };
    const replies = await Promise.all([BASE, PEER].map((base) => call('/v1/missions/run', body, base)));
    assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409], JSON.stringify(replies).slice(0, 300));
    assert.equal(await started(`req_${requestIdPrefix}:step:%`), 2);
  }
});

rmSync(dir, { recursive: true, force: true });
await db.close();
if (failures) {
  console.log(`[single-write] ${failures} failed`);
  process.exit(1);
}
console.log('[single-write] all checks passed');
