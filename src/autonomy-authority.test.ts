/**
 * Autonomy grant authority, against Core's real PolicyEngine, ApprovalGate and
 * orchestrators (in-memory stores; no Postgres).
 *
 *  A. A command cannot bring its own grant.
 *  B. A mission cannot either, including when an approval resumes it.
 *  C. Only a registered human approver issues grants, inside their tenant.
 *  D. The track record comes from recorded runs, not the request.
 *  E. A properly earned grant still works, for its service and environment only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import {
  ApprovalGate,
  AutonomyGrant,
  EventEmitter,
  ExecutionRegistry,
  InMemoryApprovalStore,
  InMemoryEventSink,
  InMemoryMissionRepository,
  InMemoryRunRepository,
  InMemoryTelemetrySink,
  InMemoryWorkflowRepository,
  MissionOrchestrator,
  MockExecutionAdapter,
  Orchestrator,
  PolicyEngine,
  Telemetry,
  capability,
  createAgentActor,
  createHumanActor,
  createRootAuthority,
  systemClock,
  type Actor,
  type AgentActor,
  type EvaluationResult,
  type ExecutionObject,
} from '@aion/core';
import type { PrincipalRole } from './auth/types.js';
import type { ControlPlane } from './control-plane.js';
import { handleGatewayRequest } from './gateway.js';
import { Logger } from './logger.js';

const logger = new Logger(
  { service: 'aion-runtime-test', environment: 'test', gitSha: 'test', serviceVersion: '0.0.0' },
  'error',
);

const TENANT = 'tenant_a';
const OTHER = 'tenant_b';
const UPDATE = capability('crm.contact.update');
const SEND = capability('crm.message.send');
const SERVICE = 'crm.contact.update@1';
const SEND_SERVICE = 'crm.message.send@1';
const NOW = '2026-12-26T12:00:00.000Z';

type Body = Record<string, any>;

function build(environment: 'staging' | 'production' = 'staging', mode: 'required' | 'open' = 'required') {
  const human = (name: string) =>
    createHumanActor({ name, permissions: [UPDATE, SEND], maxRiskLevel: 'R3' } as never) as Actor;
  const launcher = human('Launcher');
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
      permissions: [UPDATE],
      maxRiskLevel: 'R2',
      allowedData: ['crm.contacts'],
      policyVersion: 'sis-v1.0/test',
      executionEvidence: 'executions?actor_id={actor_id}',
      revocationState: 'active',
      environment: 'staging',
    }),
    delegatedAuthority: createRootAuthority({
      subject: { kind: 'human', ref: 'owner@example.com' },
      tenantId: TENANT,
      grantReason: 'fixture',
      capabilities: [UPDATE],
      dataScopes: ['crm.contacts'],
      createdAt: NOW,
    }),
  } as AgentActor;

  const actors = new Map<string, Actor>([launcher, approver, agent].map((a) => [a.actorId, a]));
  const executions = new Map<string, ExecutionObject>();
  const evaluations: EvaluationResult[] = [];
  const grants = new Map<string, AutonomyGrant>();
  const approvals = new InMemoryApprovalStore();
  const runs = new InMemoryRunRepository();
  const missions = new InMemoryMissionRepository();
  const workflows = new InMemoryWorkflowRepository();
  const service = (key: string, cap: string, risk: string) => ({
    serviceKey: key,
    version: 1,
    capability: cap,
    riskLevel: risk,
    status: 'active',
    approvalRequired: true,
    requiredPermissions: [cap],
    owner: 'test',
    evalRefs: [],
  });
  const services = new Map([
    [SERVICE, service(SERVICE, UPDATE, 'R2')],
    [SEND_SERVICE, service(SEND_SERVICE, SEND, 'R3')],
  ]);

  const policyEngine = new PolicyEngine({
    risk: { capabilityRisk: { [UPDATE]: 'R2', [SEND]: 'R3' } },
    gatedCapabilities: [UPDATE, SEND],
  });
  const registry = new ExecutionRegistry();
  registry.register(new MockExecutionAdapter({ name: 'mock', capabilities: [UPDATE, SEND] }));
  const orchestrator = new Orchestrator({
    policyEngine,
    registry,
    approvalGate: new ApprovalGate(approvals),
    runRepository: runs,
    events: new EventEmitter(new InMemoryEventSink(), systemClock),
    telemetry: new Telemetry(new InMemoryTelemetrySink(), systemClock),
    clock: systemClock,
  });

  const principal = (id: string, actorId: string, roles: PrincipalRole[]) => ({
    token: `${id}-token`,
    principal: { principalId: id, kind: 'operator' as const, actorId, tenantIds: [TENANT], roles },
  });
  const cp = {
    dataLayer: {
      actors: {
        get: async (id: string) => actors.get(id),
        list: async () => [...actors.values()],
        save: async (a: Actor) => void actors.set(a.actorId, a),
      },
      services: { getByKey: async (k: string) => services.get(k) },
      runs: Object.assign(runs, {
        getByRequestId: async () => undefined,
      }),
      approvals,
      missions,
      workflows,
      executions: {
        get: async (id: string) => executions.get(id),
        getByRunId: async (id: string) => [...executions.values()].find((e) => e.runId === id),
        listRecentForTenant: async (t: string) =>
          [...executions.values()].filter((e) => e.tenantId === t),
        save: async (e: ExecutionObject) => void executions.set(e.executionId, e),
      },
      evaluations: {
        getByExecutionId: async (id: string) => evaluations.find((e) => e.executionId === id),
        listForTenant: async (t: string, o?: { serviceKey?: string }) =>
          evaluations.filter((e) => e.tenantId === t && (!o?.serviceKey || e.serviceKey === o.serviceKey)),
      },
      autonomyGrants: {
        get: async (id: string) => grants.get(id),
        save: async (g: AutonomyGrant) => void grants.set(g.grantId, g),
        getActive: async (q: Body) =>
          [...grants.values()].find(
            (g) =>
              g.status === 'active' &&
              g.tenantId === q.tenantId &&
              g.agentId === q.agentId &&
              g.environment === q.environment &&
              ((q.serviceKey && g.serviceKey === q.serviceKey) ||
                (q.capability && g.capability === q.capability)),
          ),
      },
      outcomes: { create: async (i: Body) => ({ ...i, outcomeId: 'out_fixture', createdAt: NOW }) },
    },
    policyEngine,
    orchestrator,
    missionOrchestrator: new MissionOrchestrator({ orchestrator, missions, workflows }),
    routingOverrides: new Map(),
    environment,
    auth: {
      mode,
      provider: 'api-key',
      apiKeys: [
        principal('launch', launcher.actorId, ['invoke']),
        principal('approve', approver.actorId, ['approve']),
        principal('worker', agent.actorId, ['invoke', 'approve']),
      ],
    },
  } as unknown as ControlPlane;

  const call = async (who: string, method: string, path: string, body?: unknown, tenant = TENANT) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = {
      headers: { authorization: `Bearer ${who}-token`, 'x-aion-tenant-id': tenant },
      async *[Symbol.asyncIterator]() {
        yield* chunks;
      },
    } as unknown as IncomingMessage;
    const res = await handleGatewayRequest(method, path, req, cp, logger);
    assert.ok(res);
    return { status: res.status, body: res.body as Body };
  };
  const command = (actor: Actor, extra: Body = {}) => ({
    name: 'Update a contact',
    actor,
    serviceKey: SERVICE,
    payload: { contactId: 'c1' },
    ...extra,
  });
  /** One agent run, approved by the human, and evaluated. */
  const finishedRun = async (quality = 1) => {
    const queued = await call('worker', 'POST', '/v1/commands', command(agent));
    assert.equal(queued.body.status, 'awaiting_approval', JSON.stringify(queued.body));
    const done = await call('approve', 'POST', `/v1/approvals/${queued.body.approval.approvalId}/decision`, {
      approve: true,
    });
    assert.equal(done.body.status, 'completed', JSON.stringify(done.body));
    const id = done.body.execution.executionId as string;
    evaluations.push({
      executionId: id,
      tenantId: TENANT,
      serviceKey: SERVICE,
      qualityScore: quality,
      success: true,
      humanIntervention: false,
      policyEvents: [],
    } as unknown as EvaluationResult);
    return id;
  };
  const promote = (who: string, extra: Body = {}, tenant = TENANT) =>
    call(who, 'POST', '/v1/autonomy/promote', {
      agentId: agent.agentId,
      serviceKey: SERVICE,
      l4Allowed: true,
      ...extra,
    }, tenant);
  return { cp, call, command, finishedRun, promote, launcher, approver, agent, grants, executions, evaluations, approvals, missions, workflows };
}

const claimedEvidence = {
  sampleCount: 1000,
  successCount: 1000,
  policyViolationCount: 0,
  humanInterventionCount: 0,
  sumEvalScore: 1000,
};

const selfWritten = (agentId: string, extra: Body = {}) => ({
  grantId: 'agr_self',
  agentId,
  serviceKey: SERVICE,
  tenantId: TENANT,
  environment: 'staging',
  currentLevel: 'L4',
  eligibleLevel: 'L4',
  evidence: {
    sampleCount: 1000, successRate: 1, policyViolationRate: 0, rollbackRate: 0,
    humanInterventionRate: 0, evalScore: 1, costVariance: 0, evaluationIds: [],
  },
  status: 'active',
  grantReason: 'self',
  grantedBy: 'human',
  l4Allowed: true,
  maxWaiveRisk: 'R2',
  lastReviewedAt: NOW,
  createdAt: NOW,
  metadata: { issuedByActorId: 'act_someone' },
  ...extra,
});

test('A: a command carrying its own grant still waits for approval, for humans and agents', async () => {
  for (const mode of ['required', 'open'] as const) {
    const t = build('staging', mode);
    for (const [who, actor] of [['launch', t.launcher], ['worker', t.agent]] as const) {
      const r = await t.call(who, 'POST', '/v1/commands',
        t.command(actor, { metadata: { autonomyGrant: selfWritten(t.agent.agentId), note: 'kept' } }));
      assert.equal(r.status, 202, JSON.stringify(r.body));
      assert.equal(r.body.status, 'awaiting_approval');
      assert.equal(r.body.approval.command.metadata.autonomyGrant, undefined);
      assert.equal(r.body.approval.command.metadata.note, 'kept', 'other metadata is untouched');
    }
  }
});

test('B: a mission carrying its own grant stops at the first gated step', async () => {
  const t = build();
  const r = await t.call('launch', 'POST', '/v1/missions/run', {
    actor: t.launcher,
    mission: { name: 'M', owner: 'loo', objective: 'x' },
    workflow: { name: 'W', steps: [{ name: 'update', capability: UPDATE, riskLevel: 'R2' }] },
    metadata: { autonomyGrant: selfWritten(t.agent.agentId) },
  });
  assert.equal(r.body.status, 'awaiting_approval', JSON.stringify(r.body));
});

test('B: approving one mission step does not carry a stored grant into the next', async () => {
  const t = build();
  const r = await t.call('launch', 'POST', '/v1/missions/run', {
    actor: t.launcher,
    mission: { name: 'M', owner: 'loo', objective: 'x' },
    workflow: {
      name: 'W',
      steps: [
        { name: 'send', capability: SEND, riskLevel: 'R3' },
        { name: 'update', capability: UPDATE, riskLevel: 'R2' },
      ],
    },
    metadata: { operatorLoopAutoContinue: true },
  });
  assert.equal(r.body.status, 'awaiting_approval', JSON.stringify(r.body));
  // A row queued before this check existed.
  const [pending] = await t.approvals.list('pending');
  assert.ok(pending);
  await t.approvals.save({
    ...pending,
    command: {
      ...pending.command,
      metadata: { ...pending.command.metadata, autonomyGrant: selfWritten(t.agent.agentId) },
    },
  });
  const done = await t.call('approve', 'POST', `/v1/approvals/${pending.approvalId}/decision`, { approve: true });
  assert.equal(done.body.status, 'completed', JSON.stringify(done.body));
  const next = await t.approvals.list('pending');
  assert.equal(next.length, 1, 'the next gated step waits for its own decision');
  assert.equal(next[0]!.command.capability, UPDATE);
});

test('C: only a registered human approver may issue, and only in their tenant', async () => {
  const t = build();
  for (let i = 0; i < 25; i++) await t.finishedRun();
  const refused: [Awaited<ReturnType<typeof t.promote>>, number, string][] = [
    [await t.promote('launch'), 403, 'approve_forbidden'],
    [await t.promote('worker'), 403, 'approver_not_human'],
    [await t.promote('approve', {}, OTHER), 403, 'tenant_forbidden'],
    [await t.promote('approve', { agentId: 'agt_unknown' }), 404, 'agent_not_found'],
    [await t.promote('approve', { serviceKey: undefined, capability: UPDATE }), 400, 'service_required'],
    [await t.promote('approve', { serviceKey: 'crm.nothing@1' }), 404, 'service_not_found'],
    [await t.promote('approve', { serviceKey: SEND_SERVICE, serviceRisk: 'R1' }), 409, 'high_risk_service'],
    [await t.promote('approve', { environment: 'production' }), 400, 'environment_mismatch'],
  ];
  for (const [res, status, code] of refused) {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.error, code);
  }
  assert.equal(t.grants.size, 0);
});

test('D: claimed evidence is ignored; recorded runs decide', async () => {
  const t = build();
  const none = await t.promote('approve', { evidence: claimedEvidence });
  assert.equal(none.status, 409, JSON.stringify(none.body));
  assert.match(none.body.message, /0 finished runs on record/);

  for (let i = 0; i < 24; i++) await t.finishedRun();
  const early = await t.promote('approve', { evidence: claimedEvidence });
  assert.equal(early.body.grant.currentLevel, 'L3', '24 runs is one short of L4');
  assert.equal(early.body.grant.evidence.sampleCount, 24);

  // A twenty-fifth run that nobody evaluated earns nothing toward quality.
  t.evaluations.length = 0;
  await t.finishedRun();
  const unrated = await t.promote('approve', { evidence: claimedEvidence });
  assert.equal(unrated.status, 409, JSON.stringify(unrated.body));
});

test('D: a refused run or a worse second evaluation counts against the agent', async () => {
  const t = build();
  let last = '';
  for (let i = 0; i < 30; i++) last = await t.finishedRun();
  t.evaluations.push({ ...t.evaluations[0]!, executionId: last as never, success: false, qualityScore: 0 });
  const withBad = await t.promote('approve');
  assert.equal(withBad.body.grant.currentLevel, 'L3', JSON.stringify(withBad.body));

  t.evaluations.pop();
  const queued = await t.call('worker', 'POST', '/v1/commands', t.command(t.agent));
  await t.call('approve', 'POST', `/v1/approvals/${queued.body.approval.approvalId}/decision`, { approve: false });
  const withRefusal = await t.promote('approve');
  assert.notEqual(withRefusal.body.grant?.currentLevel, 'L4', JSON.stringify(withRefusal.body));
});

test('E: an earned grant waives the gate for that agent and service, and can be withdrawn', async () => {
  const t = build();
  for (let i = 0; i < 25; i++) await t.finishedRun();
  const issued = await t.promote('approve', { grantedBy: 'policy', capability: SEND });
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  assert.equal(issued.body.grant.currentLevel, 'L4');
  assert.equal(issued.body.grant.grantedBy, 'human');
  assert.equal(issued.body.grant.capability, undefined, 'covers the service only');
  assert.equal(issued.body.grant.metadata.issuedByActorId, t.approver.actorId);

  const run = await t.call('worker', 'POST', '/v1/commands', t.command(t.agent));
  assert.equal(run.body.status, 'completed', JSON.stringify(run.body));
  const human = await t.call('launch', 'POST', '/v1/commands', t.command(t.launcher));
  assert.equal(human.body.status, 'awaiting_approval', 'the grant is the agent’s, not everyone’s');

  const foreign = await t.call('approve', 'POST', '/v1/autonomy/demote', { grantId: issued.body.grant.grantId }, OTHER);
  assert.equal(foreign.body.error, 'tenant_forbidden');
  const back = await t.call('approve', 'POST', '/v1/autonomy/demote', { grantId: issued.body.grant.grantId });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  const after = await t.call('worker', 'POST', '/v1/commands', t.command(t.agent));
  assert.equal(after.body.status, 'awaiting_approval');
});

test('E: a stored grant with no issuer, or from another environment, waives nothing', async () => {
  const noIssuer = build();
  const g = AutonomyGrant.parse(selfWritten(noIssuer.agent.agentId, { metadata: {} }));
  noIssuer.grants.set(g.grantId, g);
  const a = await noIssuer.call('worker', 'POST', '/v1/commands', noIssuer.command(noIssuer.agent));
  assert.equal(a.body.status, 'awaiting_approval', JSON.stringify(a.body));

  const prod = build('production');
  const s = AutonomyGrant.parse(selfWritten(prod.agent.agentId));
  prod.grants.set(s.grantId, s);
  const b = await prod.call('worker', 'POST', '/v1/commands', prod.command(prod.agent, { environment: 'staging' }));
  assert.equal(b.body.status, 'awaiting_approval', JSON.stringify(b.body));
});
