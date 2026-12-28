/**
 * What an approval, or an earned autonomy grant, may still start when the work
 * is about to run. Core's real gate and orchestrators, the real gateway, and
 * in-memory stores, so a change can be made at an exact moment. The same rules
 * over PostgreSQL and two Runtime processes: scripts/approval-use-proof.sh.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import {
  ApprovalGate,
  EventEmitter,
  ExecutionRegistry,
  InMemoryApprovalStore,
  InMemoryEventSink,
  InMemoryMissionRepository,
  InMemoryRunRepository,
  InMemoryTelemetrySink,
  InMemoryWorkflowRepository,
  MissionOrchestrator,
  Orchestrator,
  PolicyEngine,
  Telemetry,
  buildAutonomyEvidence,
  capability,
  createAgentActor,
  createAutonomyGrant,
  createHumanActor,
  createRootAuthority,
  systemClock,
  type Actor,
  type AgentActor,
  type AutonomyGrant,
  type ExecutionObject,
} from '@aion/core';
import type { PrincipalRole } from './auth/types.js';
import type { ControlPlane } from './control-plane.js';
import { createDispatchGuard } from './dispatch-guard.js';
import { handleGatewayRequest } from './gateway.js';
import { Logger } from './logger.js';

const logger = new Logger(
  { service: 'aion-runtime-test', environment: 'test', gitSha: 'test', serviceVersion: '0.0.0' },
  'error',
);
const TENANT = 'tenant_a';
const UPDATE = capability('crm.contact.update'); // R2, gated
const NOTE = capability('crm.note.create'); // R1, not gated
const SEARCH = capability('crm.contact.search'); // R0, all an observe agent may do
const DRAFT = capability('crm.message.draft'); // R1, assist tier
type Body = Record<string, any>;

function build({ requireRegistryCompleteness = true } = {}) {
  const human = (name: string) => createHumanActor({ name, permissions: [UPDATE, NOTE], maxRiskLevel: 'R3' });
  const operator = human('Operator');
  const approver = human('Approver');
  const agent = {
    ...createAgentActor({
      name: 'Contact agent',
      purpose: 'Keeps contacts current',
      owner: 'owner@example.com',
      domain: 'revenue',
      role: 'copilot',
      tenantId: TENANT,
      actionTier: 'execute',
      permissions: [UPDATE, NOTE],
      maxRiskLevel: 'R2',
      policyVersion: 'test',
      executionEvidence: 'executions',
      revocationState: 'active',
      environment: 'staging',
    }),
    delegatedAuthority: createRootAuthority({
      subject: { kind: 'human', ref: 'owner@example.com' },
      tenantId: TENANT,
      grantReason: 'fixture',
      capabilities: [UPDATE, NOTE],
      dataScopes: [],
    }),
  } as AgentActor;

  const actors = new Map<string, Actor>([operator, approver, agent].map((a) => [a.actorId, a as Actor]));
  const change = (patch: Partial<AgentActor>) =>
    void actors.set(agent.actorId, { ...(actors.get(agent.actorId) as AgentActor), ...patch });
  const grants = new Map<string, AutonomyGrant>();
  const executions = new Map<string, ExecutionObject>();
  const approvals = new InMemoryApprovalStore();
  const runs = new InMemoryRunRepository();
  const missions = new InMemoryMissionRepository();
  const workflows = new InMemoryWorkflowRepository();
  const events = new InMemoryEventSink();
  /** Work that reached the provider side, and a hook that runs while it is there. */
  const dispatched: string[] = [];
  const hooks: { onDispatch?: () => void; onApproved?: () => void; onAuthorized?: () => void } = {};

  const policyEngine = new PolicyEngine({
    risk: { capabilityRisk: { [UPDATE]: 'R2', [NOTE]: 'R1', [SEARCH]: 'R0', [DRAFT]: 'R1' } },
    gatedCapabilities: [UPDATE],
  });
  const registry = new ExecutionRegistry();
  registry.register({
    name: 'spy',
    canHandle: () => true,
    execute: async (request) => {
      dispatched.push(request.capability);
      hooks.onDispatch?.();
      const at = new Date().toISOString();
      return {
        status: 'succeeded', executor: 'spy', startedAt: at, completedAt: at,
        durationMs: 0, cost: { units: 1 }, metadata: {},
      };
    },
  });
  const actorStore = {
    get: async (id: string) => actors.get(id),
    list: async () => [...actors.values()],
    save: async (a: Actor) => void actors.set(a.actorId, a),
  };
  const grantStore = {
    get: async (id: string) => grants.get(id),
    getActive: async (q: Body) => {
      const found = [...grants.values()].find((g) => g.status === 'active' && g.capability === q.capability);
      // Authorization has read the grant; anything after this is "in between".
      if (found) queueMicrotask(() => hooks.onAuthorized?.());
      return found;
    },
  };
  const orchestrator = new Orchestrator({
    policyEngine,
    registry,
    approvalGate: new ApprovalGate(approvals, systemClock, { defaultTtlMs: 60_000 }),
    runRepository: {
      get: (id) => runs.get(id),
      list: () => runs.list(),
      getByRequestId: (id) => runs.getByRequestId(id),
      save: async (run) => {
        await runs.save(run);
        if (run.state === 'approved') hooks.onApproved?.();
      },
    },
    events: new EventEmitter(events, systemClock),
    telemetry: new Telemetry(new InMemoryTelemetrySink(), systemClock),
    clock: systemClock,
    dispatchGuard: createDispatchGuard({ actors: actorStore, autonomyGrants: grantStore, policyEngine, requireRegistryCompleteness } as never),
  });
  const key = (id: string, actorId: string, roles: PrincipalRole[]) => ({
    token: `${id}-token`,
    principal: { principalId: id, kind: 'operator' as const, actorId, tenantIds: [TENANT], roles },
  });
  const cp = {
    dataLayer: {
      actors: actorStore,
      services: { getByKey: async () => undefined },
      runs: Object.assign(runs, { getByRequestId: async () => undefined }),
      approvals,
      missions,
      workflows,
      executions: {
        get: async (id: string) => executions.get(id),
        getByRunId: async (id: string) => [...executions.values()].find((e) => e.runId === id),
        save: async (e: ExecutionObject) => void executions.set(e.executionId, e),
      },
      evaluations: { getByExecutionId: async () => undefined },
      autonomyGrants: grantStore,
      outcomes: { create: async (i: Body) => ({ ...i, outcomeId: 'out_x', createdAt: new Date().toISOString() }) },
    },
    policyEngine,
    orchestrator,
    missionOrchestrator: new MissionOrchestrator({ orchestrator, missions, workflows }),
    routingOverrides: new Map(),
    environment: 'staging',
    auth: {
      mode: 'required',
      provider: 'api-key',
      apiKeys: [
        key('operator', operator.actorId, ['invoke']),
        key('approve', approver.actorId, ['approve']),
        key('worker', agent.actorId, ['invoke']),
      ],
    },
  } as unknown as ControlPlane;

  const call = async (who: string, path: string, body: unknown) => {
    const req = {
      headers: { authorization: `Bearer ${who}-token`, 'x-aion-tenant-id': TENANT },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(body));
      },
    } as unknown as IncomingMessage;
    const res = await handleGatewayRequest('POST', path, req, cp, logger);
    assert.ok(res);
    return { status: res.status, body: res.body as Body };
  };
  const submit = (cap: string) => call('worker', '/v1/commands', { name: 'x', actor: agent, capability: cap });
  const park = async () => {
    const r = await submit(UPDATE);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    return r.body.approval.approvalId as string;
  };
  const decide = (id: string, approve = true) => call('approve', `/v1/approvals/${id}/decision`, { approve });
  const mission = (capabilities: string[], extra: Body = {}) =>
    call('operator', '/v1/missions/run', {
      actor: agent,
      mission: { name: 'M', owner: 'o', objective: 'x' },
      workflow: {
        name: 'W',
        steps: capabilities.map((c, i) => ({ name: `s${i}`, capability: c, riskLevel: c === UPDATE ? 'R2' : 'R1' })),
      },
      metadata: { operatorLoopAutoContinue: true },
      ...extra,
    });
  const giveGrant = () => {
    const grant = {
      ...createAutonomyGrant({
        agentId: agent.agentId, tenantId: TENANT, environment: 'staging', capability: UPDATE,
        currentLevel: 'L4', eligibleLevel: 'L4', l4Allowed: true, grantReason: 'fixture', grantedBy: 'human',
        evidence: buildAutonomyEvidence({
          sampleCount: 50, successCount: 50, policyViolationCount: 0, humanInterventionCount: 0,
          sumEvalScore: 50, costs: [1],
        }),
      } as never),
      metadata: { issuedByActorId: approver.actorId },
    } as AutonomyGrant;
    grants.set(grant.grantId, grant);
    return grant;
  };
  return { park, decide, submit, mission, change, giveGrant, grants, hooks, dispatched, approvals, runs, executions, events };
}

/** Refused, recorded as denied, never dispatched, and the approval is spent. */
async function assertRefused(t: ReturnType<typeof build>, r: { status: number; body: Body }, id: string, code: string) {
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.status, 'denied');
  assert.equal(r.body.error, code);
  assert.ok(r.body.message);
  assert.equal(r.body.decision.decision, 'DENY');
  const run = await t.runs.get(r.body.run.runId);
  assert.equal(run?.state, 'denied');
  const exe = [...t.executions.values()].find((e) => e.runId === run?.runId);
  assert.equal(exe?.status, 'denied');
  assert.equal(exe?.tenantId, TENANT);
  assert.equal(exe?.auditTrace.find((e) => e.event === 'execution.refused')?.detail?.['code'], code);
  assert.ok((await t.approvals.get(id as never))?.consumedAt);
  assert.ok(!t.events.typeSequence().includes('execution.started'));
  assert.deepEqual(t.dispatched, []);
}

test('control: an approval runs the work once and is consumed', async () => {
  const t = build();
  const id = await t.park();
  const r = await t.decide(id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.error, undefined);
  assert.deepEqual(t.dispatched, [UPDATE]);
  assert.ok((await t.approvals.get(id as never))?.consumedAt);
  assert.equal((await t.decide(id)).status, 409);
  assert.equal(t.dispatched.length, 1);
});

for (const [name, patch, code] of [
  ['revoked', { revocationState: 'revoked' }, 'agent_revoked'],
  ['suspended', { revocationState: 'suspended' }, 'agent_revoked'],
  ['stripped of the permission', { permissions: [NOTE] }, 'permission_withdrawn'],
  ['given a lower risk ceiling', { maxRiskLevel: 'R1' }, 'permission_withdrawn'],
  ['moved to another tenant', { tenantId: 'tenant_b' }, 'agent_tenant_changed'],
  ['lowered to observe', { actionTier: 'observe' }, 'action_tier_denied'],
] as [string, Partial<AgentActor>, string][]) {
  test(`an agent ${name} while its approval waits does not run`, async () => {
    const t = build();
    const id = await t.park();
    t.change(patch);
    await assertRefused(t, await t.decide(id), id, code);
    // Bringing the agent back does not bring the approval back.
    t.change({ revocationState: 'active', permissions: [UPDATE, NOTE], maxRiskLevel: 'R2', tenantId: TENANT, actionTier: 'execute' });
    assert.equal((await t.decide(id)).status, 409);
    assert.deepEqual(t.dispatched, []);
  });
}

test('an agent revoked between the decision and the dispatch does not run', async () => {
  const t = build();
  const id = await t.park();
  t.hooks.onApproved = () => t.change({ revocationState: 'revoked' });
  await assertRefused(t, await t.decide(id), id, 'agent_revoked');
});

test('a human can still reject the request of a revoked agent', async () => {
  const t = build();
  const id = await t.park();
  t.change({ revocationState: 'revoked' });
  const r = await t.decide(id, false);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, undefined);
  assert.equal((await t.approvals.get(id as never))?.status, 'rejected');
});

test('a mission cannot be launched for a revoked agent', async () => {
  const t = build();
  t.change({ revocationState: 'revoked' });
  const r = await t.mission([NOTE]);
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.error, 'agent_revoked');
  assert.deepEqual(t.dispatched, []);
});

for (const [name, tier] of [
  ['declared observe', { actionTier: 'observe' }],
  ['at autonomy L0 with no declared tier', { actionTier: undefined, autonomyLevel: 'L0', policyVersion: undefined }],
] as [string, Partial<AgentActor>][]) {
  test(`a mission runs nothing above the tier of an agent ${name}`, async () => {
    for (const step of [NOTE, UPDATE]) {
      const t = build({ requireRegistryCompleteness: false });
      t.change({ ...tier, permissions: [UPDATE, NOTE, SEARCH] });
      const r = await t.mission([SEARCH, step, SEARCH]);
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.equal(r.body.error, 'action_tier_denied');
      assert.equal(r.body.stoppedAtStep, 1);
      assert.equal(r.body.steps[0].status, 'completed', 'a step its tier allows still runs');
      assert.equal(r.body.steps[1].status, 'denied');
      assert.deepEqual(t.dispatched, [SEARCH]);
      assert.equal((await t.approvals.list('pending')).length, 0, 'no human is asked to approve it');
    }
  });
}

test('an assist agent drafts in a mission but does not write', async () => {
  const t = build();
  t.change({ actionTier: 'assist', permissions: [DRAFT, NOTE] });
  const r = await t.mission([DRAFT, NOTE]);
  assert.equal(r.body.error, 'action_tier_denied', JSON.stringify(r.body));
  assert.deepEqual(t.dispatched, [DRAFT]);
});

test('without required sign-in, an L1 agent with no declared tier and no registry record still works', async () => {
  const t = build({ requireRegistryCompleteness: false });
  t.change({ actionTier: undefined, autonomyLevel: 'L1', policyVersion: undefined });
  const r = await t.mission([NOTE]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(t.dispatched, [NOTE]);
});

test('a resumed mission is held to the same rules', async () => {
  for (const [patch, code] of [
    [{ actionTier: 'observe' }, 'action_tier_denied'],
    [{ executionEvidence: undefined }, 'registry_incomplete'],
  ] as [Partial<AgentActor>, string][]) {
    const t = build();
    const first = await t.mission([NOTE]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    t.change(patch);
    const root = first.body.rootExecutionId;
    const r = await t.mission([NOTE, NOTE], { resumeFromStep: 1, rootExecutionId: root, parentExecutionId: root });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.error, code);
    assert.equal(r.body.stoppedAtStep, 1);
    assert.deepEqual(t.dispatched, [NOTE], 'only the first mission wrote');
  }
});

for (const [field, patch] of [
  ['permission_tier', { actionTier: undefined }],
  ['delegated_authority', { delegatedAuthority: undefined }],
  ['policy_version', { policyVersion: undefined }],
  ['execution_evidence', { executionEvidence: undefined }],
] as [string, Partial<AgentActor>][]) {
  test(`a mission does no execute-tier work for an agent whose record lacks ${field}`, async () => {
    for (const step of [NOTE, UPDATE]) {
      const t = build();
      t.change({ ...patch, permissions: [UPDATE, NOTE, SEARCH] });
      const r = await t.mission([SEARCH, step]);
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.equal(r.body.error, 'registry_incomplete');
      assert.match(r.body.message, new RegExp(field));
      assert.deepEqual(t.dispatched, [SEARCH], 'reading needs no complete record');
      assert.equal((await t.approvals.list('pending')).length, 0);
    }
  });
}

test('a mission refused at launch says why, in the response and on the execution', async () => {
  const t = build();
  t.change({ actionTier: 'observe', permissions: [NOTE, SEARCH] });
  const r = await t.mission([SEARCH, NOTE]);
  assert.equal(r.body.error, 'action_tier_denied');
  assert.ok(r.body.message);
  assert.equal(r.body.steps[0].refusal, null);
  assert.deepEqual(r.body.steps[1].refusal, { code: r.body.error, reason: r.body.message });
  const trace = t.executions.get(r.body.steps[1].executionId)!.auditTrace.filter((e) => e.event === 'execution.refused');
  assert.equal(trace.length, 1);
  assert.equal(trace[0]?.detail?.['code'], 'action_tier_denied');

  const denied = build();
  denied.change({ permissions: [NOTE] });
  const p = await denied.mission([UPDATE]);
  assert.equal(p.status, 403, JSON.stringify(p.body));
  assert.equal(p.body.error, 'policy_denied');
  assert.ok(p.body.message);

  const fine = await build().mission([NOTE]);
  assert.equal(fine.body.error, undefined);
});

test('a mission continued by an approval stops at a step above its agent’s lowered tier', async () => {
  const t = build();
  const r = await t.mission([UPDATE, NOTE]);
  t.hooks.onDispatch = () => t.change({ actionTier: 'observe' });
  const done = await t.decide(r.body.steps[0].approvalId);
  assert.equal(done.body.status, 'completed', JSON.stringify(done.body));
  assert.equal(done.body.continuation.status, 'denied');
  assert.equal(done.body.continuation.error, 'action_tier_denied');
  assert.deepEqual(t.dispatched, [UPDATE]);
});

test('a mission stops at the next step once its agent is revoked', async () => {
  const t = build();
  t.hooks.onDispatch = () => t.change({ revocationState: 'revoked' });
  const r = await t.mission([NOTE, NOTE, NOTE]);
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.stoppedAtStep, 1);
  assert.deepEqual(t.dispatched, [NOTE]);
  assert.equal(r.body.steps[1].status, 'denied');
});

for (const next of [NOTE, UPDATE]) {
  test(`a mission resumed by an approval stops when its agent is revoked meanwhile (next step ${next})`, async () => {
    const t = build();
    const r = await t.mission([UPDATE, next]);
    assert.equal(r.body.status, 'awaiting_approval', JSON.stringify(r.body));
    t.hooks.onDispatch = () => t.change({ revocationState: 'revoked' });
    const done = await t.decide(r.body.steps[0].approvalId);
    assert.equal(done.body.status, 'completed', JSON.stringify(done.body));
    assert.deepEqual(t.dispatched, [UPDATE]);
    assert.equal(done.body.continuation.status, 'denied');
    assert.equal(done.body.continuation.steps[0].status, 'denied');
    assert.equal((await t.approvals.list('pending')).length, 0, 'no gate is left waiting');
  });
}

test('a mission gate does not run for an agent revoked while it waited', async () => {
  const t = build();
  const r = await t.mission([UPDATE, NOTE]);
  const id = r.body.steps[0].approvalId as string;
  t.change({ revocationState: 'revoked' });
  const done = await t.decide(id);
  await assertRefused(t, done, id, 'agent_revoked');
  assert.equal(done.body.continuation, undefined);
});

test('an autonomy grant waives the gate only while it stands', async () => {
  const t = build();
  const grant = t.giveGrant();
  assert.equal((await t.submit(UPDATE)).body.status, 'completed');
  assert.equal(t.dispatched.length, 1);

  // Withdrawn after authorization read it, before the work starts.
  t.hooks.onAuthorized = () => t.grants.set(grant.grantId, { ...grant, status: 'revoked' });
  const r = await t.submit(UPDATE);
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(r.body.decision.reason, /autonomy/);
  assert.equal(t.dispatched.length, 1);

  t.hooks.onAuthorized = undefined;
  assert.equal((await t.submit(UPDATE)).body.status, 'awaiting_approval');
});
