/** The CRM adapter works for the tenant Runtime verified, never for one the caller names. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capability, type ExecutionRequest, type ExternalSideEffect } from '@aion/core';
import { FakeGhlBackend } from './fake-ghl-backend.js';
import { GhlAdapter } from './ghl-adapter.js';

const [A, B] = ['tenant-a', 'tenant-b'];

function setup() {
  const rows = new Map<string, ExternalSideEffect>();
  const at = (key: string, tenantId: string) => `${tenantId} ${key}`;
  const backend = new FakeGhlBackend();
  const adapter = new GhlAdapter({
    backend,
    sideEffects: {
      getByIdempotencyKey: async (key: string, tenantId: string) => rows.get(at(key, tenantId)),
      saveOnce: async (effect: ExternalSideEffect) => {
        const k = at(effect.idempotencyKey, effect.tenantId);
        const stored = rows.get(k);
        if (!stored) rows.set(k, effect);
        return { effect: stored ?? effect, inserted: !stored };
      },
    } as never,
  });
  return { adapter, backend, rows };
}

const human = { actorType: 'human', actorId: 'act_h' };
const agent = (tenantId?: string) => ({ actorType: 'agent', actorId: 'act_a', tenantId });
const task = (command: Record<string, unknown>, payload: Record<string, unknown> = {}) =>
  ({
    capability: capability('crm.task.create'),
    riskLevel: 'R1',
    command: {
      executionId: 'exe_scope',
      name: 'task',
      metadata: {},
      ...command,
      payload: { contactId: 'c1', title: 'Call back', ...payload },
    },
  }) as unknown as ExecutionRequest;

test('a tenant named only in metadata or payload is not used', async () => {
  const { adapter, backend, rows } = setup();
  for (const request of [
    task({ actor: human, metadata: { tenantId: B } }),
    task({ actor: human }, { tenantId: B }),
    task({ actor: agent(), metadata: { tenantId: B } }),
    task({ actor: agent(A), tenantId: B }),
  ]) {
    const result = await adapter.execute(request);
    assert.equal(result.error?.code, 'TENANT_REQUIRED');
  }
  assert.equal(backend.taskCount(B), 0);
  assert.equal(rows.size, 0);
});

test('the verified tenant wins over any other name in the command', async () => {
  const { adapter, backend } = setup();
  for (const request of [
    task({ actor: human, tenantId: A, metadata: { tenantId: B } }, { tenantId: B }),
    task({ actor: agent(A), metadata: { tenantId: B } }, { title: 'Second', tenantId: B }),
  ]) {
    assert.equal((await adapter.execute(request)).status, 'succeeded');
  }
  assert.equal(backend.taskCount(A), 2);
  assert.equal(backend.taskCount(B), 0);
});

test('the same idempotency key in two tenants is two separate writes', async () => {
  const { adapter, backend } = setup();
  const run = async (tenantId: string, title: string) =>
    (await adapter.execute(task({ actor: agent(tenantId) }, { title, idempotencyKey: 'shared' })))
      .output as { idempotentReplay: boolean; body: { title: string } };

  assert.equal((await run(A, 'for A')).body.title, 'for A');
  const other = await run(B, 'for B');
  assert.equal(other.idempotentReplay, false);
  assert.equal(other.body.title, 'for B');
  assert.equal(backend.taskCount(B), 1);
  assert.equal((await run(A, 'again')).idempotentReplay, true);
  assert.equal(backend.taskCount(A), 1);
});
