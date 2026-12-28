/**
 * AIO-136 — Runtime authority, approval and restart recovery, end to end.
 *
 * Drives a real Runtime process over HTTP (AION_AUTH_MODE=required) against real
 * PostgreSQL. Dispatches are counted by scripts/lib/authority-proof-provider.mjs,
 * outside the Runtime process. Run: npm run proof:runtime-local-authority
 *
 * pass(...)     the requirement holds.
 * knownGap(...) the requirement does NOT hold. The assertion pins today's behaviour,
 *               so the run fails when it changes and the evidence must be updated.
 *
 * This is not the full list of unmet requirements: see the table in docs/evidence.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  AUTONOMY_PROMOTION_THRESHOLDS,
  buildAutonomyEvidence,
  capability,
  createAgentActor,
  createAutonomyGrant,
  createHumanActor,
  createRootAuthority,
  type AgentActor,
  type AutonomyGrant,
} from '@aion/core';
import { createDataLayer } from '@aion/data';

type Json = Record<string, any>;

const PHASE = process.env.AUTHORITY_PROOF_PHASE ?? '';
const STATE = required('AUTHORITY_PROOF_STATE');
const DISPATCH_LOG = required('AUTHORITY_PROOF_DISPATCH_LOG');
const BASE = required('AION_RUNTIME_URL');
// The only tenants proof-guard accepts when the same disposable database is reused.
const TENANT = 'aion-proof-synthetic';
const FOREIGN = 'aion-proof-foreign';
const UPDATE = 'crm.contact.update'; // R2, gated
const TASK = 'crm.task.create'; // R1, not gated
const SEND = 'crm.message.send'; // R3, always gated
const ROUNDS = 40;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required (run scripts/runtime-local-authority-proof.sh)`);
  return value;
}

interface Key {
  token: string;
  principalId: string;
  kind: string;
  actorId: string;
  tenantIds: string[];
  roles: string[];
}
interface State {
  keys: Key[];
  agents: Record<string, AgentActor>;
  results: { id: string; outcome: 'PASS' | 'GAP'; text: string }[];
  parked: Json;
  crash: Json;
  receipt: Json;
}

const state: State = existsSync(STATE)
  ? (JSON.parse(readFileSync(STATE, 'utf8')) as State)
  : { keys: [], agents: {}, results: [], parked: {}, crash: {}, receipt: {} };
const saveState = () => writeFileSync(STATE, JSON.stringify(state), { mode: 0o600 });

function pass(id: string, text: string): void {
  state.results.push({ id, outcome: 'PASS', text });
  console.log(`[PASS ${id}] ${text}`);
}
function knownGap(id: string, text: string): void {
  state.results.push({ id, outcome: 'GAP', text });
  console.log(`[GAP  ${id}] requirement NOT met: ${text}`);
}

/** Out-of-band operator access (migration identity): provisioning and ledger reads only. */
const admin = createDataLayer({
  connectionString: required('MIGRATION_DATABASE_URL'),
  applicationName: 'authority-proof-admin',
  ssl: false,
});
const sql = async (text: string, params: unknown[] = []): Promise<Json[]> =>
  (await admin.pool.query(text, params)).rows as Json[];

// ── Receiving-side counters ─────────────────────────────────────────────────
const dispatches = (): Json[] =>
  readFileSync(DISPATCH_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Json);
const count = (kind: 'adapter' | 'provider' | 'effect', tag: string): number =>
  dispatches().filter((d) => d.kind === kind && d.tag === tag).length;
function assertDispatches(tag: string, adapter: number, effect: number, why: string): void {
  assert.deepEqual(
    { adapter: count('adapter', tag), effect: count('effect', tag) },
    { adapter, effect },
    `${why}: dispatches for ${tag}`,
  );
}

// ── HTTP ────────────────────────────────────────────────────────────────────
interface Reply {
  status: number;
  body: Json;
  text: string;
}
async function http(
  who: string | null,
  method: string,
  path: string,
  body?: unknown,
  opts: { tenant?: string } = {},
): Promise<Reply> {
  const key = who ? state.keys.find((k) => k.principalId === who) : undefined;
  if (who && !key) throw new Error(`no key for ${who}`);
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-aion-tenant-id': opts.tenant ?? key?.tenantIds[0] ?? TENANT,
      ...(key ? { authorization: `Bearer ${key.token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as Json, text };
}

const newTag = (name: string) => `${name}-${randomUUID().slice(0, 8)}`;

function command(agent: string, service: string, tag: string, payload: Json = {}, extra: Json = {}): Json {
  const base: Json =
    service === UPDATE
      ? { contactId: `contact_${tag}`, firstName: 'Synthetic' }
      : service === TASK
        ? { contactId: `contact_${tag}`, title: 'Synthetic follow-up' }
        : { contactId: `contact_${tag}`, body: 'Synthetic message' };
  return {
    name: `authority proof ${tag}`,
    actor: state.agents[agent],
    serviceKey: `${service}@1`,
    requestId: `req_${tag}`,
    payload: { ...base, ...payload, proofTag: tag },
    ...extra,
  };
}
const submit = (who: string, body: Json) => http(who, 'POST', '/v1/commands', body);
const decide = (who: string, approvalId: string, approve: boolean, extra: Json = {}, tenant?: string) =>
  http(who, 'POST', `/v1/approvals/${approvalId}/decision`, { approve, ...extra }, tenant ? { tenant } : {});
const effectsOf = async (executionId: string): Promise<Json[]> =>
  (await http('worker', 'GET', `/v1/side-effects?executionId=${executionId}`)).body.sideEffects as Json[];

async function park(tag: string, payload: Json = {}, agent = 'worker'): Promise<Reply> {
  const reply = await submit(agent, command(agent, UPDATE, tag, payload));
  assert.equal(reply.status, 202, reply.text);
  assert.equal(reply.body.status, 'awaiting_approval');
  return reply;
}

// ── Fixtures ────────────────────────────────────────────────────────────────
function agent(name: string, tenantId: string, permissions: string[], over: Json = {}): AgentActor {
  const caps = permissions.map((p) => capability(p));
  return {
    ...createAgentActor({
      name,
      purpose: 'AIO-136 synthetic proof',
      owner: 'proof-owner',
      domain: 'revenue',
      role: 'copilot',
      tenantId,
      actionTier: 'execute',
      permissions: caps,
      maxRiskLevel: 'R3',
      policyVersion: 'proof/1',
      executionEvidence: 'executions?actor_id={actor_id}',
      revocationState: 'active',
      environment: 'staging',
    }),
    delegatedAuthority: createRootAuthority({
      subject: { kind: 'human', ref: 'proof-owner' },
      tenantId,
      grantReason: 'synthetic proof',
      capabilities: caps,
      dataScopes: [],
      createdAt: new Date().toISOString(),
    }),
    ...over,
  } as AgentActor;
}

async function init(): Promise<void> {
  const all = [UPDATE, TASK, SEND];
  state.agents = {
    worker: agent('Worker', TENANT, all),
    ungranted: agent('Ungranted', TENANT, [TASK]),
    lowceiling: agent('Low ceiling', TENANT, all, { maxRiskLevel: 'R1' }),
    revocable: agent('Revocable', TENANT, all),
    budgeted: agent('Budgeted', TENANT, all, { costBudget: 1 }),
    foreigner: agent('Foreigner', FOREIGN, all),
  };
  const key = (principalId: string, kind: string, actorId: string, tenantId: string, roles: string[]): Key => ({
    token: randomBytes(24).toString('hex'),
    principalId,
    kind,
    actorId,
    tenantIds: [tenantId],
    roles,
  });
  const human = (name: string) => createHumanActor({ name, permissions: [] });
  const approver = human('Approver');
  const foreignApprover = human('Foreign approver');
  const registrar = human('Registrar');
  state.keys = [
    ...Object.entries(state.agents).map(([id, a]) =>
      key(id, 'agent-worker', a.actorId, a.tenantId as string, ['invoke']),
    ),
    key('approver', 'operator', approver.actorId, TENANT, ['approve']),
    key('foreign-approver', 'operator', foreignApprover.actorId, FOREIGN, ['approve']),
    key('registrar', 'operator', registrar.actorId, TENANT, ['register']),
  ];
  for (const actor of [...Object.values(state.agents), approver, foreignApprover, registrar]) {
    await admin.actors.save(actor);
  }
}

// ── Phase: main ─────────────────────────────────────────────────────────────
async function deny(): Promise<void> {
  let tag = newTag('deny-auth');
  let r = await http(null, 'POST', '/v1/commands', command('worker', TASK, tag));
  assert.equal(r.status, 401, r.text);
  assertDispatches(tag, 0, 0, 'no bearer token');

  tag = newTag('deny-permission');
  r = await submit('ungranted', command('ungranted', UPDATE, tag));
  assert.equal(r.status, 403, r.text);
  assertDispatches(tag, 0, 0, 'permission not granted');

  // Same missing grant, reached through the policy engine: persists a denied execution.
  tag = newTag('deny-policy');
  const direct = command('ungranted', UPDATE, tag, {}, { capability: UPDATE });
  delete direct.serviceKey;
  r = await submit('ungranted', direct);
  assert.equal(r.status, 403, r.text);
  assert.equal(r.body.decision.decision, 'DENY');
  assert.equal(r.body.execution.status, 'denied');
  assertDispatches(tag, 0, 0, 'policy denial');

  tag = newTag('deny-ceiling');
  r = await submit('lowceiling', command('lowceiling', UPDATE, tag));
  assert.equal(r.status, 403, r.text);
  assertDispatches(tag, 0, 0, 'risk above actor ceiling');
  pass('A1', 'no token, missing permission, policy DENY and risk ceiling: refused, 0 adapter dispatches');

  tag = newTag('deny-reject');
  const parked = await park(tag);
  r = await decide('approver', parked.body.approval.approvalId, false);
  assert.equal(r.status, 403, r.text);
  assert.equal(r.body.run.state, 'denied');
  r = await decide('approver', parked.body.approval.approvalId, true);
  assert.equal(r.status, 409, r.text);
  assertDispatches(tag, 0, 0, 'human rejection');
  pass('A2', 'human rejection is final (later approve = 409), 0 adapter dispatches');
}

async function pending(): Promise<void> {
  const tag = newTag('pending');
  const parked = await park(tag, { fields: { note: 'exact approved payload', n: 7 } });
  const replay = await submit('worker', command('worker', UPDATE, tag));
  assert.equal(replay.status, 202, replay.text);
  assert.equal(replay.body.run.runId, parked.body.run.runId);
  const own = await submit('worker', command('worker', UPDATE, newTag('pending-own')));
  const self = await decide('worker', own.body.approval.approvalId, true);
  assert.equal(self.status, 403, self.text);
  assertDispatches(tag, 0, 0, 'pending approval');
  state.parked = {
    tag,
    approvalId: parked.body.approval.approvalId,
    runId: parked.body.run.runId,
    executionId: parked.body.execution.executionId,
    payload: command('worker', UPDATE, tag, { fields: { note: 'exact approved payload', n: 7 } }).payload,
  };
  pass('B1', 'pending: resubmission stays parked, the worker cannot approve itself, 0 adapter dispatches');
}

async function tenants(): Promise<void> {
  let tag = newTag('tenant-agent');
  let r = await submit('foreigner', command('worker', TASK, tag));
  assert.equal(r.status, 403, r.text);
  assertDispatches(tag, 0, 0, 'foreign key using this tenant agent');

  tag = newTag('tenant-resource');
  r = await submit('worker', command('worker', TASK, tag, {}, { resourceTenantId: FOREIGN }));
  assert.equal(r.status, 403, r.text);
  assertDispatches(tag, 0, 0, 'resource in another tenant');
  pass('C1', 'foreign principal and foreign resource tenant: 403, 0 adapter dispatches');

  tag = newTag('tenant-approver');
  const parked = await park(tag);
  const id = parked.body.approval.approvalId as string;
  for (const header of [FOREIGN, TENANT]) {
    r = await decide('foreign-approver', id, true, {}, header);
    assert.ok([403, 404].includes(r.status), r.text);
  }
  const [row] = await sql('SELECT status FROM approvals WHERE approval_id = $1', [id]);
  assert.equal(row?.status, 'pending');
  assertDispatches(tag, 0, 0, 'foreign approver');
  pass('C2', 'approver from another tenant cannot decide under either header; approval stays pending, 0 dispatches');

  tag = newTag('tenant-workspace');
  r = await submit('worker', command('worker', TASK, tag, { workspaceId: FOREIGN }));
  assert.equal(r.body.status, 'failed', r.text);
  assert.equal(r.body.result.error.code, 'TENANT_WORKSPACE_MISMATCH');
  assert.equal(count('provider', tag), 0);
  assert.equal(count('adapter', tag), 1);
  pass('C3', 'foreign workspace in the payload: refused inside the adapter (1 adapter entry), 0 provider calls');
}

async function grants(): Promise<void> {
  const worker = state.agents.worker!;
  const n = AUTONOMY_PROMOTION_THRESHOLDS.L4.minExecutions;
  const grant = (over: Json = {}): AutonomyGrant =>
    createAutonomyGrant({
      agentId: worker.agentId,
      tenantId: TENANT,
      environment: 'staging',
      serviceKey: `${UPDATE}@1`,
      currentLevel: 'L4',
      eligibleLevel: 'L4',
      evidence: buildAutonomyEvidence({
        sampleCount: n, successCount: n, policyViolationCount: 0, humanInterventionCount: 0, sumEvalScore: n,
      }),
      grantReason: 'synthetic proof',
      grantedBy: 'human',
      l4Allowed: true,
      metadata: { issuedByActorId: 'proof-issuer' },
      ...over,
    } as Parameters<typeof createAutonomyGrant>[0]);
  const withGrant = async (g: AutonomyGrant, service = UPDATE, extra: Json = {}) => {
    await admin.autonomyGrants.save(g);
    const tag = newTag('grant');
    const r = await submit('worker', command('worker', service, tag, {}, extra));
    return { tag, r };
  };
  const retire = (g: AutonomyGrant) =>
    admin.autonomyGrants.save({ ...g, status: 'revoked', revokedAt: new Date().toISOString() });

  const mismatches: [string, Json, string?][] = [
    ['another service', { serviceKey: 'crm.opportunity.update@1' }],
    ['another tenant', { tenantId: FOREIGN }],
    ['another environment', { environment: 'production' }],
    ['another agent', { agentId: state.agents.revocable!.agentId }],
    ['no recorded issuer', { metadata: {} }],
    ['R3 service', { serviceKey: `${SEND}@1` }, SEND],
  ];
  for (const [why, over, service] of mismatches) {
    const g = grant(over);
    const { tag, r } = await withGrant(g, service ?? UPDATE);
    assert.equal(r.status, 202, `${why}: ${r.text}`);
    assertDispatches(tag, 0, 0, `grant for ${why}`);
    await retire(g);
  }
  const forged = newTag('grant-forged');
  const r = await submit('worker', command('worker', UPDATE, forged, {}, { metadata: { autonomyGrant: grant() } }));
  assert.equal(r.status, 202, r.text);
  assertDispatches(forged, 0, 0, 'grant supplied by the caller');
  pass('D1', `grant scope mismatch (${mismatches.map((m) => m[0]).join(', ')}, caller-supplied): waives nothing, 0 dispatches`);

  // Positive control, or the mismatches above would prove nothing.
  const good = grant();
  const ok = await withGrant(good);
  assert.equal(ok.r.body.status, 'completed', ok.r.text);
  assertDispatches(ok.tag, 1, 1, 'matching grant');
  const demote = await http('approver', 'POST', '/v1/autonomy/demote', { grantId: good.grantId });
  assert.equal(demote.status, 200, demote.text);
  const after = newTag('grant-revoked');
  const gated = await submit('worker', command('worker', UPDATE, after));
  assert.equal(gated.status, 202, gated.text);
  assertDispatches(after, 0, 0, 'revoked grant');
  pass('D2', 'control: the matching grant dispatches once; after it is revoked over HTTP the gate is back, 0 dispatches');
}

async function revocation(): Promise<void> {
  const id = state.agents.revocable!.actorId;
  const first = newTag('revoke-control');
  const control = await submit('revocable', command('revocable', TASK, first));
  assert.equal(control.body.status, 'completed', control.text);
  assertDispatches(first, 1, 1, 'active agent');
  for (const action of ['suspend', 'revoke']) {
    const change = await http('registrar', 'POST', `/v1/registry/agents/${id}/${action}`, {});
    assert.equal(change.status, 200, change.text);
    const tag = newTag(action);
    const r = await submit('revocable', command('revocable', TASK, tag));
    assert.equal(r.status, 403, r.text);
    assert.equal(r.body.error, 'agent_revoked');
    assertDispatches(tag, 0, 0, `${action}d agent`);
  }
  pass('F1', 'a suspended or revoked agent cannot submit new work: 403, 0 dispatches, no restart needed');
}

async function ambiguous(): Promise<void> {
  const tag = newTag('ambiguous');
  const idempotencyKey = `proof_${tag}`;
  const body = command('worker', TASK, tag, { proofMode: 'timeout-after-effect', idempotencyKey });
  const r = await submit('worker', body);
  assert.equal(r.body.status, 'failed', r.text);
  const replay = await submit('worker', body);
  assert.equal(replay.body.status, 'failed', replay.text);
  assertDispatches(tag, 1, 1, 'same request after a timeout');
  const again = await submit('worker', { ...body, requestId: `req_${tag}_2` });
  assert.equal(again.body.result.error.code, 'AMBIGUOUS_WRITE_NOT_REPLAYED', again.text);
  assert.equal(count('effect', tag), 1);
  pass('H1', 'timeout after the provider applied the write: reported failed, not success; same request or same key is not sent again');

  const [effect] = await effectsOf(r.body.execution.executionId as string);
  assert.equal(effect?.status, 'failed');
  assert.equal(effect?.metadata.ambiguousWrite, true);
  assert.equal(r.body.run.state, 'failed');
  state.parked.ambiguousTag = tag;
  state.parked.ambiguousExecutionId = r.body.execution.executionId;
}

async function concurrency(): Promise<void> {
  const N = 10;
  for (let round = 0; round < ROUNDS; round += 1) {
    const tag = newTag('dup-submit');
    const body = command('worker', TASK, tag);
    const replies = await Promise.all(Array.from({ length: N }, () => submit('worker', body)));
    assert.equal(new Set(replies.map((r) => r.body.run.runId)).size, 1);
    assertDispatches(tag, 1, 1, 'concurrent submits');
  }
  pass('I1', `${N} concurrent submits of one requestId, ${ROUNDS} rounds: one run and 1 dispatch each`);
}

async function costCeiling(): Promise<void> {
  const tag = newTag('cost');
  const r = await submit('budgeted', command('budgeted', TASK, tag));
  assert.equal(r.body.status, 'completed', r.text);
  assert.equal(state.agents.budgeted!.costBudget, 1);
  assert.ok(r.body.execution.cost.units > 1, r.text);
  assertDispatches(tag, 1, 1, 'action over the agent cost budget');
  knownGap('L1', `cost ceiling: an agent with costBudget 1 ran an action costing ${r.body.execution.cost.units} units; Runtime passes no cost estimate to policy`);
}

// ── Phase: resume (after SIGKILL) ───────────────────────────────────────────
async function resume(): Promise<void> {
  const { tag, approvalId, executionId, runId, payload } = state.parked as Record<string, any>;
  assertDispatches(tag, 0, 0, 'pending across a SIGKILL');
  const replay = await submit('worker', command('worker', UPDATE, tag));
  assert.equal(replay.status, 202, replay.text);
  assertDispatches(tag, 0, 0, 'pending after restart');
  pass('B2', 'still pending after SIGKILL and restart, 0 adapter dispatches');

  const r = await decide('approver', approvalId, true, { payload: { contactId: 'swapped' }, command: { payload: {} } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.run.runId, runId);
  assertDispatches(tag, 1, 1, 'approved after restart');
  const sent = dispatches().find((d) => d.kind === 'provider' && d.tag === tag);
  assert.deepEqual(sent?.payload, payload);
  const second = await decide('approver', approvalId, true);
  assert.equal(second.status, 409, second.text);
  const resubmit = await submit('worker', command('worker', UPDATE, tag));
  assert.equal(resubmit.body.idempotentReplay, true, resubmit.text);
  assertDispatches(tag, 1, 1, 'second decision and resubmission');
  pass('G1', 'approved after a real restart: the exact parked payload is sent once; a second decision is 409 and a resubmission is a replay');

  // Ledger attribution, read from PostgreSQL rather than from the response.
  const [exe] = await sql('SELECT * FROM executions WHERE execution_id = $1', [executionId]);
  const approver = state.keys.find((k) => k.principalId === 'approver')!;
  assert.equal(exe?.tenant_id, TENANT);
  assert.equal(exe?.actor_id, state.agents.worker!.actorId);
  assert.equal(exe?.approval_id, approvalId);
  assert.equal(exe?.metadata.serviceKey, `${UPDATE}@1`);
  const granted = (exe?.audit_trace as Json[]).find((e) => e.event === 'approval.granted');
  assert.equal(granted?.detail.principalId, 'approver');
  const [gate] = await sql('SELECT * FROM approvals WHERE approval_id = $1', [approvalId]);
  assert.deepEqual(
    [gate?.status, gate?.decided_by, gate?.execution_id, gate?.tenant_id],
    ['granted', approver.actorId, executionId, TENANT],
  );
  const events = (await sql('SELECT event_type FROM events WHERE run_id = $1', [runId])).map((e) => e.event_type);
  for (const type of ['command.received', 'approval.requested', 'approval.granted', 'execution.started', 'execution.completed']) {
    assert.equal(events.filter((e) => e === type).length, 1, `one ${type} event`);
  }
  const effects = await effectsOf(executionId);
  assert.equal(effects.length, 1);
  assert.equal(effects[0]!.externalResourceId, dispatches().find((d) => d.kind === 'effect' && d.tag === tag)?.externalResourceId);
  state.receipt = effects[0]!;
  pass('J1', 'ledger links tenant, actor, service, run, approval, approving principal, execution and provider resource');
  assert.equal(effects[0]!.approvalId, undefined, 'GAP CLOSED: the side-effect row now carries approvalId');
  knownGap('J2', 'the side-effect row does not name its approval; the two are linked only through the execution');

  const [ambiguousRow] = await effectsOf(state.parked.ambiguousExecutionId as string);
  assert.equal(count('effect', state.parked.ambiguousTag as string), 1);
  assert.equal(ambiguousRow?.status, 'failed', 'GAP CLOSED: the ambiguous write was reconciled');
  knownGap('H2', 'after a restart the provider still holds the ambiguous write and the ledger still says failed: Runtime has no read-back and no route to settle it');
}

// ── Phase: crash / recover ──────────────────────────────────────────────────
async function crash(): Promise<void> {
  const tag = newTag('crash');
  state.crash = { tag };
  await assert.rejects(submit('worker', command('worker', TASK, tag, { proofMode: 'crash-after-effect' })));
  assertDispatches(tag, 1, 1, 'process killed after the effect');
}

async function recover(): Promise<void> {
  const [receipt] = await effectsOf(state.parked.executionId as string);
  assert.deepEqual(receipt, state.receipt);
  pass('G3', 'the receipt (side-effect id, provider resource, result hash) is identical after another crash and restart');

  const tag = state.crash.tag as string;
  await submit('worker', command('worker', TASK, tag, { proofMode: 'crash-after-effect' }));
  assertDispatches(tag, 1, 1, 'resubmission after a crash');
  pass('H4', 'process killed during a provider write: resubmitting the request after restart does not send it again');
}

function summary(): void {
  const passes = state.results.filter((r) => r.outcome === 'PASS');
  const gaps = state.results.filter((r) => r.outcome === 'GAP');
  assert.equal(dispatches().filter((d) => d.tag === 'untagged').length, 0, 'every dispatch is attributed to a scenario');
  console.log(`\n[proof-authority] ${passes.length} PASS, ${gaps.length} KNOWN GAP (requirement not met): ${gaps.map((g) => g.id).join(', ')}`);
  console.log('[proof-authority] not a certification: docs/evidence lists every requirement, including those this script does not test');
  if (process.env.AUTHORITY_PROOF_STRICT === '1' && gaps.length > 0) process.exitCode = 1;
}

const PHASES: Record<string, (() => void | Promise<void>)[]> = {
  init: [init],
  main: [deny, pending, tenants, grants, revocation, ambiguous, concurrency, costCeiling],
  resume: [resume],
  crash: [crash],
  recover: [recover],
  summary: [summary],
};

try {
  const steps = PHASES[PHASE];
  if (!steps) throw new Error(`unknown AUTHORITY_PROOF_PHASE "${PHASE}"`);
  for (const step of steps) await step();
  saveState();
} catch (err) {
  console.error(`[FAIL ${PHASE}]`, err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
} finally {
  await admin.close();
}
