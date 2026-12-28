// Driven by scripts/approval-use-proof.sh. Counts started work from the
// append-only events table, read over the migration identity.
import assert from 'node:assert/strict';
import { capability, createAgentActor, createHumanActor, createRootAuthority } from '@aion/core';
import { createDataLayer } from '@aion/data';

const { BASE, PEER, AGENT, OPERATOR, AGENT_KEY, OPERATOR_KEY, MIGRATION_DATABASE_URL } = process.env;
const TENANT = 'aion-proof-synthetic';
const UPDATE = capability('crm.contact.update'); // R2, gated
const TASK = capability('crm.task.create'); // R1, not gated
const caps = [UPDATE, TASK];
const stamp = `${process.pid}-${Date.now()}`;
let n = 0;
let failures = 0;

const db = createDataLayer({ connectionString: MIGRATION_DATABASE_URL, applicationName: 'approval-use-proof', ssl: false });
const sql = async (text, params = []) => (await db.pool.query(text, params)).rows;
const started = async (runId) =>
  (await sql("SELECT 1 FROM events WHERE run_id = $1 AND event_type = 'execution.started'", [runId])).length;
const approvalRow = async (id) => (await sql('SELECT * FROM approvals WHERE approval_id = $1', [id]))[0];

const agent = {
  ...createAgentActor({
    name: 'Proof agent', purpose: 'proof', owner: 'proof@example.com', domain: 'revenue', role: 'copilot',
    tenantId: TENANT, actionTier: 'execute', permissions: caps, maxRiskLevel: 'R3', policyVersion: 'proof',
    executionEvidence: 'executions', revocationState: 'active', environment: 'staging',
  }),
  actorId: AGENT,
  delegatedAuthority: createRootAuthority({
    subject: { kind: 'human', ref: 'proof@example.com' }, tenantId: TENANT, grantReason: 'proof',
    capabilities: caps, dataScopes: [],
  }),
};
await db.actors.save(agent);
await db.actors.save({ ...createHumanActor({ name: 'Proof operator', permissions: [] }), actorId: OPERATOR });

async function call(key, method, path, body, base = BASE) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-aion-tenant-id': TENANT },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}
const contact = () => ({ contactId: `contact_${stamp}_${n}`, firstName: 'Synthetic' });
async function park() {
  n += 1;
  const r = await call(AGENT_KEY, 'POST', '/v1/commands', {
    name: 'Proof', actor: agent, serviceKey: `${UPDATE}@1`, requestId: `req_approval_use_${stamp}_${n}`, payload: contact(),
  });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return { id: r.body.approval.approvalId, runId: r.body.run.runId, approval: r.body.approval };
}
const decide = (id, approve = true, base = BASE) =>
  call(OPERATOR_KEY, 'POST', `/v1/approvals/${id}/decision`, { approve }, base);
const setState = async (action) => {
  const r = await call(OPERATOR_KEY, 'POST', `/v1/registry/agents/${AGENT}/${action}`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const setExpiry = (id, value) => sql('UPDATE approvals SET expires_at = $2 WHERE approval_id = $1', [id, value]);

async function check(label, fn) {
  try {
    await fn();
    console.log(`[PASS] ${label}`);
  } catch (err) {
    failures += 1;
    console.log(`[FAIL] ${label}: ${String(err.message).split('\n')[0].slice(0, 300)}`);
  }
}

await check('control: an approval runs the work once and is recorded as consumed', async () => {
  const p = await park();
  const r = await decide(p.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'completed');
  assert.equal(await started(p.runId), 1);
  assert.ok((await approvalRow(p.id)).consumed_at, 'consumed');
  assert.equal((await decide(p.id)).status, 409);
});

await check('ten concurrent approvals over two processes, 25 rounds: one winner, one start, nine 409', async () => {
  for (let round = 0; round < 25; round += 1) {
    const p = await park();
    const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => decide(p.id, true, i % 2 ? PEER : BASE)));
    assert.deepEqual(replies.map((r) => r.status).sort(), [200, ...Array(9).fill(409)], `round ${round}`);
    assert.equal(await started(p.runId), 1, `round ${round}`);
  }
});

await check('approve and reject racing over two processes, 15 rounds: the record and the work agree', async () => {
  for (let round = 0; round < 15; round += 1) {
    const p = await park();
    const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => decide(p.id, i % 2 === 0, i % 3 ? PEER : BASE)));
    assert.equal(replies.filter((r) => r.status === 409).length, 5, `round ${round}`);
    const { status } = await approvalRow(p.id);
    assert.equal(await started(p.runId), status === 'granted' ? 1 : 0, `round ${round}: ${status}`);
  }
});

for (const action of ['revoke', 'suspend']) {
  await check(`${action} while the approval waits: refused with a reason, recorded as denied, not started`, async () => {
    const p = await park();
    await setState(action);
    try {
      const r = await decide(p.id);
      assert.equal(r.status, 403, JSON.stringify(r.body).slice(0, 200));
      assert.equal(r.body.error, 'agent_revoked');
      assert.match(r.body.message, /agent is (revoked|suspended)/);
    } finally {
      await setState('reactivate');
    }
    assert.equal((await db.runs.get(p.runId)).state, 'denied');
    const [exe] = await sql('SELECT status, tenant_id FROM executions WHERE run_id = $1', [p.runId]);
    assert.deepEqual(exe, { status: 'denied', tenant_id: TENANT });
    assert.equal((await decide(p.id)).status, 409, 'not usable after reactivation');
    assert.equal(await started(p.runId), 0);
  });
}

await check('an agent moved to another tenant meanwhile: refused, the record stays in the old tenant', async () => {
  const p = await park();
  await db.actors.save({ ...agent, tenantId: 'aion-proof-foreign' });
  try {
    const r = await decide(p.id);
    assert.equal(r.status, 403, JSON.stringify(r.body).slice(0, 200));
    assert.equal(r.body.error, 'agent_tenant_changed');
  } finally {
    await db.actors.save(agent);
  }
  const [exe] = await sql('SELECT status, tenant_id FROM executions WHERE run_id = $1', [p.runId]);
  assert.deepEqual(exe, { status: 'denied', tenant_id: TENANT });
  assert.equal(await started(p.runId), 0);
});

const mission = (steps) => call(OPERATOR_KEY, 'POST', '/v1/missions/run', {
  actor: agent,
  mission: { name: 'Proof', owner: 'proof', objective: 'proof' },
  workflow: { name: 'Proof', steps },
  stepPayloads: { 0: contact(), 1: { ...contact(), title: 'Synthetic' } },
  metadata: { operatorLoopAutoContinue: true },
});
const steps = [
  { name: 'update', capability: UPDATE, riskLevel: 'R2' },
  { name: 'task', capability: TASK, riskLevel: 'R1' },
];
await check('control: a mission gate resumes and the next step follows', async () => {
  const m = await mission(steps);
  assert.equal(m.status, 202, JSON.stringify(m.body).slice(0, 300));
  const r = await decide(m.body.steps[0].approvalId);
  assert.equal(r.body.continuation?.status, 'completed', JSON.stringify(r.body).slice(0, 300));
  assert.equal(await started(r.body.continuation.steps[0].runId), 1);
});
await check('a revoked agent: its waiting mission gate is refused, and a new mission cannot be launched', async () => {
  const m = await mission(steps);
  await setState('revoke');
  try {
    const r = await decide(m.body.steps[0].approvalId);
    assert.equal(r.status, 403, JSON.stringify(r.body).slice(0, 200));
    assert.equal(r.body.error, 'agent_revoked');
    assert.equal(r.body.continuation, undefined);
    assert.equal(await started(m.body.steps[0].runId), 0);
    const launch = await mission([steps[1]]);
    assert.equal(launch.status, 403, JSON.stringify(launch.body).slice(0, 200));
    assert.equal(launch.body.error, 'agent_revoked');
  } finally {
    await setState('reactivate');
  }
});

await check('a new approval carries an expiry, 72 hours out by default', async () => {
  const { approval } = await park();
  const hours = (Date.parse(approval.expiresAt) - Date.parse(approval.requestedAt)) / 3_600_000;
  assert.equal(hours, Number(process.env.AION_APPROVAL_TTL_HOURS?.trim() || '72'));
});
await check('an expired approval: 409, still pending, not started, and it can be rejected', async () => {
  const p = await park();
  await setExpiry(p.id, new Date(Date.now() - 1000).toISOString());
  const r = await decide(p.id);
  assert.equal(r.status, 409, JSON.stringify(r.body).slice(0, 200));
  assert.match(r.body.message, /expired/);
  assert.equal((await approvalRow(p.id)).status, 'pending');
  assert.equal((await decide(p.id, false)).status, 403);
  assert.equal((await approvalRow(p.id)).status, 'rejected');
  assert.equal(await started(p.runId), 0);
});
await check('a stored row without an expiry: 409, not started, and it can be rejected', async () => {
  const p = await park();
  await setExpiry(p.id, null);
  const r = await decide(p.id);
  assert.equal(r.status, 409, JSON.stringify(r.body).slice(0, 200));
  assert.match(r.body.message, /expired/);
  assert.equal((await decide(p.id, false)).status, 403);
  assert.equal(await started(p.runId), 0);
});
await check('a stored row with an unreadable expiry: listed, and refused as expired', async () => {
  const p = await park();
  await setExpiry(p.id, 'infinity');
  const list = await call(OPERATOR_KEY, 'GET', '/v1/approvals?status=pending');
  assert.equal(list.status, 200, JSON.stringify(list.body).slice(0, 200));
  assert.ok(list.body.approvals.some((a) => a.approvalId === p.id));
  assert.equal((await decide(p.id)).status, 409);
  assert.equal((await decide(p.id, false)).status, 403);
  assert.equal(await started(p.runId), 0);
});

await db.close();
if (failures) {
  console.log(`[approval-use] ${failures} failed`);
  process.exit(1);
}
console.log('[approval-use] all checks passed');
