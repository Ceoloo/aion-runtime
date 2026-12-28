// Two tenants, one key each, against a live Runtime with its real database
// policies. Driven by scripts/tenant-boundary-proof.sh.
//   phase=shared  both keys configured: neither tenant reaches the other
//   phase=single  only tenant A's key: nothing changes for a one-tenant Runtime
import assert from 'node:assert/strict';
import { createAgentActor, createRootAuthority, capability } from '@aion/core';

const { BASE, PHASE, ACTOR_A, ACTOR_B, KEY_A, KEY_B } = process.env;
const [A, B] = ['tenant-proof-a', 'tenant-proof-b'];
const RESEARCH = capability('revenue.lead.research');
const SEARCH = capability('crm.contact.search');
const TASK = capability('crm.task.create');
const SERVICE = 'revenue.lead.research@1';
const stamp = `${process.pid}-${Date.now()}`;
let n = 0;

async function call(key, method, path, body, tenant) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      ...(tenant ? { 'x-aion-tenant-id': tenant } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  return { status: res.status, body: json, code: json.error?.code ?? json.error };
}
const person = (actorId) => ({
  actorId, actorType: 'human', name: 'Proof operator',
  permissions: [RESEARCH, SEARCH, TASK], maxRiskLevel: 'R2',
});
const command = (actorId, extra = {}) => ({
  name: 'Proof', actor: person(actorId), serviceKey: SERVICE,
  requestId: `req_tenant_proof_${stamp}_${n++}`, payload: {}, ...extra,
});
const plan = (actorId, extra = {}) => ({
  actor: person(actorId),
  mission: { name: 'Plan', owner: 'proof', objective: 'original' },
  workflow: { name: 'Steps', steps: [{ name: 'research', capability: RESEARCH, riskLevel: 'R1' }] },
  ...extra,
});
let passed = 0;
async function refused(label, code, ...args) {
  const r = await call(...args);
  assert.equal(r.code, code, `${label}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  assert.ok(r.status >= 400 && r.status < 500, label);
  passed += 1;
}
async function allowed(label, ...args) {
  const r = await call(...args);
  assert.ok(r.status < 300, `${label}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  passed += 1;
  return r.body;
}

const known = `req_tenant_proof_${stamp}_known`;
const first = await allowed('A runs work', KEY_A, 'POST', '/v1/commands', command(ACTOR_A, { requestId: known }), A);
const runId = first.run.runId;
const executionId = first.execution.executionId;
// A key with one tenant may leave the header out, for its own work and to read it back.
const bare = await allowed('A runs work without the header', KEY_A, 'POST', '/v1/commands', command(ACTOR_A));
const readBack = await allowed('A reads that run without the header', KEY_A, 'GET', `/v1/runs/${bare.run.runId}`);
assert.equal(readBack.execution?.executionId, bare.execution.executionId, 'the run comes with its execution');
const planned = await allowed('A runs a mission', KEY_A, 'POST', '/v1/missions/run', plan(ACTOR_A), A);
const { mission, workflow } = planned;
const outcomePath = `/v1/outcomes?runId=${runId}`;
const outcomeId = (await allowed('A lists its outcomes', KEY_A, 'GET', outcomePath, undefined, A)).outcomes[0].outcomeId;
const evaluation = { executionId, qualityScore: 0.9, success: true, latencyMs: 1, totalCost: 1 };
await allowed('A evaluates its run', KEY_A, 'POST', '/v1/evaluations', evaluation, A);

// Execution ids are Runtime's to give: a caller's choice never replaces a record.
const chosen = await allowed('a chosen execution id is not used', KEY_A, 'POST', '/v1/commands',
  command(ACTOR_A, { executionId }), A);
assert.notEqual(chosen.execution.executionId, executionId);
const fresh = await allowed('nor as the root of a new mission', KEY_A, 'POST', '/v1/missions/run',
  plan(ACTOR_A, { rootExecutionId: executionId }), A);
assert.notEqual(fresh.rootExecutionId, executionId);
const original = await allowed('the first record is unchanged', KEY_A, 'GET', `/v1/executions/${executionId}`, undefined, A);
assert.equal(original.execution.runId, runId);
const child = await allowed('work attaches to its own records', KEY_A, 'POST', '/v1/commands',
  command(ACTOR_A, { parentExecutionId: executionId, rootExecutionId: executionId }), A);
assert.equal(child.execution.parentExecutionId, executionId);
await refused('an unknown parent', 'execution_not_found', KEY_A, 'POST', '/v1/commands',
  command(ACTOR_A, { parentExecutionId: 'exe_00000000-0000-4000-8000-000000000000' }), A);

if (PHASE === 'single') {
  const session = `ses_${stamp}`;
  await allowed('revenue session', KEY_A, 'POST', '/v1/revenue-sessions', { sessionId: session, checkpoint: {} }, A);
  await allowed('read it back', KEY_A, 'GET', `/v1/revenue-sessions/${session}`);
  await allowed('run without a header', KEY_A, 'GET', `/v1/runs/${runId}`);
  await allowed('edit a stored mission while launching', KEY_A, 'POST', '/v1/missions/run',
    plan(ACTOR_A, { mission: { ...mission, objective: 'edited' } }), A);
  console.log(`[PASS] one tenant: ${passed} checks`);
  process.exit(0);
}

const agent = (tenantId, extra = {}) => ({
  ...createAgentActor({
    name: 'Agent', purpose: 'proof', owner: 'proof@example.com', domain: 'revenue', role: 'copilot',
    tenantId, actionTier: 'assist', permissions: [RESEARCH], allowedData: ['crm.contacts'],
    policyVersion: 'proof', executionEvidence: 'executions', revocationState: 'active', environment: 'staging',
  }),
  delegatedAuthority: createRootAuthority({
    subject: { kind: 'human', ref: 'proof@example.com' }, tenantId, grantReason: 'proof',
    capabilities: [RESEARCH], dataScopes: ['crm.contacts'],
  }),
  ...extra,
});
const agentA = agent(A);
await allowed('A registers an agent', KEY_A, 'PUT', '/v1/registry/agents', agentA, A);
await allowed('B runs its own work', KEY_B, 'POST', '/v1/commands', command(ACTOR_B), B);

// Naming the other tenant.
for (const path of [
  '/v1/scorecards', '/v1/missions', '/v1/executions', '/v1/approvals', '/v1/side-effects',
  '/v1/implementations', '/v1/economics', '/v1/autonomy/grants', '/v1/actors',
  '/v1/registry/agents', '/v1/registry/inventory', '/v1/assurance/evidence',
  `/v1/routing/recommend?serviceKey=${SERVICE}`, `/v1/missions/${mission.missionId}`,
  `/v1/missions/${mission.missionId}/economics`, `/v1/executions/${executionId}`,
  `/v1/executions/${executionId}/evaluation`, `/v1/runs/${runId}`, `/v1/outcomes/${outcomeId}`,
]) await refused(`B names A: GET ${path}`, 'tenant_forbidden', KEY_B, 'GET', path, undefined, A);
for (const [method, path, body] of [
  ['POST', '/v1/evaluations', evaluation],
  ['POST', '/v1/implementations', { clientRef: 'x', clientName: 'x', ownerId: 'x' }],
  ['POST', '/v1/routing/override', {}],
  ['PATCH', `/v1/missions/${mission.missionId}`, { status: 'paused' }],
  ['POST', '/v1/commands', command(ACTOR_B)],
  ['POST', '/v1/missions/run', plan(ACTOR_B)],
]) await refused(`B names A: ${method} ${path}`, 'tenant_forbidden', KEY_B, method, path, body, A);

// Naming itself, with the other tenant's ids.
await refused('run', 'run_not_found', KEY_B, 'GET', `/v1/runs/${runId}`, undefined, B);
await refused('run, no header', 'run_not_found', KEY_B, 'GET', `/v1/runs/${runId}`);
await refused('repeated request id', 'request_id_in_use', KEY_B, 'POST', '/v1/commands', command(ACTOR_B, { requestId: known }), B);
await refused('outcome', 'tenant_isolation_denied', KEY_B, 'GET', `/v1/outcomes/${outcomeId}`, undefined, B);
await refused('outcomes', 'tenant_isolation_denied', KEY_B, 'GET', outcomePath, undefined, B);
await refused('patch outcome', 'tenant_isolation_denied', KEY_B, 'PATCH', `/v1/outcomes/${outcomeId}`, { value: 1 }, B);
await refused('create outcome', 'tenant_isolation_denied', KEY_B, 'POST', '/v1/outcomes', { runId }, B);
await refused('evaluation', 'execution_not_found', KEY_B, 'POST', '/v1/evaluations', { ...evaluation, qualityScore: 0 }, B);
await refused('command on a mission', 'tenant_isolation_denied', KEY_B, 'POST', '/v1/commands', command(ACTOR_B, { missionId: mission.missionId }), B);
await refused('read that mission', 'tenant_isolation_denied', KEY_B, 'GET', `/v1/missions/${mission.missionId}`, undefined, B);
await refused('run a mission', 'tenant_isolation_denied', KEY_B, 'POST', '/v1/missions/run', plan(ACTOR_B, { mission: undefined, missionId: mission.missionId }), B);
await refused('replace a mission', 'tenant_isolation_denied', KEY_B, 'POST', '/v1/missions/run', plan(ACTOR_B, { mission: { ...mission, objective: 'replaced' } }), B);
await refused('replace a workflow', 'workflow_exists', KEY_B, 'POST', '/v1/missions/run', plan(ACTOR_B, { workflow: { ...workflow, name: 'replaced' } }), B);
await refused('take an agent id', 'actor_id_in_use', KEY_B, 'PUT', '/v1/registry/agents', agent(B, { actorId: agentA.actorId }), B);
await refused('take a person id', 'actor_id_in_use', KEY_B, 'PUT', '/v1/registry/agents', agent(B, { actorId: ACTOR_A }), B);
await refused('revenue sessions', 'single_tenant_only', KEY_B, 'GET', '/v1/revenue-sessions?status=active', undefined, B);

// Execution records and idempotency keys of the other tenant.
await refused('attach to a parent', 'execution_not_found', KEY_B, 'POST', '/v1/commands', command(ACTOR_B, { parentExecutionId: executionId }), B);
await refused('attach to a root', 'execution_not_found', KEY_B, 'POST', '/v1/commands', command(ACTOR_B, { rootExecutionId: executionId }), B);
const twoSteps = { name: 'Two', steps: ['one', 'two'].map((name) => ({ name, capability: RESEARCH, riskLevel: 'R1' })) };
await refused('resume a mission under a root', 'execution_not_found', KEY_B, 'POST', '/v1/missions/run',
  plan(ACTOR_B, { workflow: twoSteps, resumeFromStep: 1, rootExecutionId: executionId }), B);
const taken = await allowed('a foreign execution id is not used', KEY_B, 'POST', '/v1/commands', command(ACTOR_B, { executionId }), B);
assert.notEqual(taken.execution.executionId, executionId);
const followUp = (actorId, title) => command(actorId, {
  serviceKey: 'crm.task.create@1', payload: { contactId: 'c1', title, idempotencyKey: `shared-${stamp}` },
});
const taskA = await allowed('A writes under a key', KEY_A, 'POST', '/v1/commands', followUp(ACTOR_A, 'for A'), A);
const taskB = await allowed('B writes under the same key', KEY_B, 'POST', '/v1/commands', followUp(ACTOR_B, 'for B'), B);
assert.equal(taskB.result.output.idempotentReplay, false);
assert.equal(taskB.result.output.body.title, 'for B');
assert.notEqual(taskB.result.output.sideEffectId, taskA.result.output.sideEffectId);
const again = await allowed('A repeats its write', KEY_A, 'POST', '/v1/commands', followUp(ACTOR_A, 'again'), A);
assert.equal(again.result.output.sideEffectId, taskA.result.output.sideEffectId);

// A tenant claimed in metadata never wins over the key's own.
const claimed = await allowed('claimed tenant, command', KEY_B, 'POST', '/v1/commands',
  command(ACTOR_B, { serviceKey: 'crm.contact.search@1', payload: { query: 'x', tenantId: A }, metadata: { tenantId: A } }));
assert.equal(claimed.execution.tenantId, B);
const claimedRun = await allowed('claimed tenant, mission', KEY_B, 'POST', '/v1/missions/run', plan(ACTOR_B, { metadata: { tenantId: A } }));
const step = await allowed('that mission step is B’s', KEY_B, 'GET', `/v1/executions/${claimedRun.steps[0].executionId}`, undefined, B);
assert.equal(step.execution.tenantId, B);

// A still has everything, unchanged.
const kept = await allowed('A reads its mission', KEY_A, 'GET', `/v1/missions/${mission.missionId}`, undefined, A);
assert.equal(kept.mission.objective, 'original');
await allowed('A reads its run', KEY_A, 'GET', `/v1/runs/${runId}`, undefined, A);
await allowed('A repeats its request', KEY_A, 'POST', '/v1/commands', command(ACTOR_A, { requestId: known }), A);
await allowed('A patches its outcome', KEY_A, 'PATCH', `/v1/outcomes/${outcomeId}`, { value: 2 }, A);
await allowed('A works on its mission', KEY_A, 'POST', '/v1/commands', command(ACTOR_A, { missionId: mission.missionId }), A);
await allowed('A runs its mission again', KEY_A, 'POST', '/v1/missions/run',
  { actor: person(ACTOR_A), missionId: mission.missionId, workflowId: workflow.workflowId }, A);
await allowed('A updates its agent', KEY_A, 'PUT', '/v1/registry/agents', { ...agentA, name: 'Renamed' }, A);
const score = await allowed('A reads its evaluation', KEY_A, 'GET', `/v1/executions/${executionId}/evaluation`, undefined, A);
assert.equal(score.evaluation.qualityScore, 0.9);
console.log(`[PASS] two tenants: ${passed} checks`);
