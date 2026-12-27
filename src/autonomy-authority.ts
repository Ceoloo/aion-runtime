/**
 * Autonomy grant authority (Mission 008 + ADR-005).
 *
 * An L4 AutonomyGrant lets R0–R2 work proceed without a human gate, so where a
 * grant comes from is itself an authority decision:
 *  - a request never carries one: Runtime attaches the durable grant or none;
 *  - in auth mode=required, only a registered human holding the `approve` role
 *    issues one, for a registered agent, a catalog service and this
 *    deployment's own environment;
 *  - the track record behind it is counted from Runtime's executions, never
 *    taken from the request body.
 *
 * mode=open (local proofs only) keeps its existing behaviour for issuing.
 */
import {
  buildAutonomyEvidence,
  type AgentActor,
  type AutonomyEnvironment,
  type AutonomyEvidence,
  type AutonomyGrant,
  type EvaluationResult,
  type ExecutionObject,
  type RiskLevel,
} from '@aion/core';
import type { ControlPlane } from './control-plane.js';
import type { AuthDenied } from './auth/authenticate.js';
import { assertPrincipalTenantAccess, principalHasRole } from './auth/authenticate.js';
import type { Principal } from './auth/types.js';

/** Command metadata only Runtime may set. */
const RUNTIME_ONLY_METADATA = ['autonomyGrant'] as const;

/** Copy of caller-supplied (or previously stored) metadata without Runtime-only fields. */
export function withoutRuntimeOnlyMetadata(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = { ...(value as Record<string, unknown>) };
  for (const key of RUNTIME_ONLY_METADATA) delete out[key];
  return out;
}

/** Autonomy scope of this deployment. The request does not get to choose it. */
export function deploymentAutonomyEnvironment(
  cp: Pick<ControlPlane, 'environment'>,
): AutonomyEnvironment {
  return cp.environment === 'production' ? 'production' : 'staging';
}

const ISSUER_KEY = 'issuedByActorId';

export function issuerMetadata(actorId: string): Record<string, unknown> {
  return { [ISSUER_KEY]: actorId };
}

/** A grant with no recorded issuer predates issuer checks and waives nothing. */
export function grantHasIssuer(grant: AutonomyGrant): boolean {
  const issuer = grant.metadata[ISSUER_KEY];
  return typeof issuer === 'string' && issuer.length > 0;
}

export interface GrantScope {
  agentId: AgentActor['agentId'];
  serviceKey: string;
  serviceRisk: RiskLevel;
  environment: AutonomyEnvironment;
  issuerActorId: string;
  evidence: AutonomyEvidence;
}

export interface GrantRefusal {
  ok: false;
  status: number;
  code: string;
  message: string;
}

const refuse = (status: number, code: string, message: string): GrantRefusal => ({
  ok: false,
  status,
  code,
  message,
});

const refuseAuth = (d: AuthDenied): GrantRefusal => refuse(d.status, d.code, d.message);

/** auth mode=required: who may issue, for what, and on which track record. */
export async function resolveGrantScope(
  cp: ControlPlane,
  principal: Principal | null,
  tenantId: string,
  raw: Record<string, unknown>,
): Promise<{ ok: true; scope: GrantScope } | GrantRefusal> {
  if (!principal) {
    return refuse(401, 'auth_required', 'authenticated principal is required to issue autonomy grants');
  }
  const tenantDenied = assertPrincipalTenantAccess(principal, tenantId, { requireTenant: true });
  if (tenantDenied) return refuseAuth(tenantDenied);
  if (!principalHasRole(principal, 'approve')) {
    return refuse(403, 'approve_forbidden', `principal ${principal.principalId} lacks approve role`);
  }
  const issuer = await cp.dataLayer.actors.get(principal.actorId as never);
  if (!issuer) {
    return refuse(403, 'actor_not_registered', `actor ${principal.actorId} is not registered`);
  }
  if (issuer.actorType !== 'human') {
    return refuse(403, 'approver_not_human', 'autonomy grants must be issued by a human actor');
  }

  const environment = deploymentAutonomyEnvironment(cp);
  if (raw.environment !== undefined && raw.environment !== environment) {
    return refuse(400, 'environment_mismatch', `this deployment issues ${environment} grants only`);
  }

  if (typeof raw.serviceKey !== 'string' || raw.serviceKey.length < 1) {
    return refuse(400, 'service_required', 'serviceKey is required: autonomy is earned per service');
  }
  const service = await cp.dataLayer.services.getByKey(raw.serviceKey as never);
  if (!service || service.status !== 'active') {
    return refuse(404, 'service_not_found', `service ${raw.serviceKey} is not active in the catalog`);
  }
  if (service.riskLevel === 'R3') {
    return refuse(409, 'high_risk_service', 'R3 services always keep their human gate');
  }

  const agent = (await cp.dataLayer.actors.list()).find(
    (a): a is AgentActor =>
      a.actorType === 'agent' && a.agentId === raw.agentId && a.tenantId === tenantId,
  );
  if (!agent) {
    return refuse(404, 'agent_not_found', 'agentId is not a registered agent in this tenant');
  }

  return {
    ok: true,
    scope: {
      agentId: agent.agentId,
      serviceKey: service.serviceKey,
      serviceRisk: service.riskLevel,
      environment,
      issuerActorId: issuer.actorId,
      evidence: await recordedEvidence(cp, tenantId, agent.actorId, service.serviceKey),
    },
  };
}

/** Newest rows Data returns per read; older history simply does not count. */
const HISTORY_LIMIT = 500;

const FINISHED = new Set(['succeeded', 'failed', 'denied', 'cancelled']);

/** Anything other than a recorded pass counts against the run. */
const isViolation = (p: EvaluationResult['policyEvents'][number]): boolean =>
  p.decision !== 'ALLOW' && p.decision !== 'REQUIRE_APPROVAL';

/**
 * Track record from durable executions. Evaluations can only lower it: a run
 * with none scores zero quality, and the worst of several is used.
 */
export async function recordedEvidence(
  cp: ControlPlane,
  tenantId: string,
  actorId: string,
  serviceKey: string,
): Promise<AutonomyEvidence> {
  const runs = (await cp.dataLayer.executions.listRecentForTenant(tenantId, HISTORY_LIMIT)).filter(
    (e: ExecutionObject) =>
      e.actorId === actorId && e.metadata['serviceKey'] === serviceKey && FINISHED.has(e.status),
  );
  const evaluations = new Map<string, EvaluationResult[]>();
  for (const ev of await cp.dataLayer.evaluations.listForTenant(tenantId, {
    serviceKey,
    limit: HISTORY_LIMIT,
  })) {
    evaluations.set(ev.executionId, [...(evaluations.get(ev.executionId) ?? []), ev]);
  }

  let successCount = 0;
  let policyViolationCount = 0;
  let humanInterventionCount = 0;
  let sumEvalScore = 0;
  for (const run of runs) {
    const evs = evaluations.get(run.executionId) ?? [];
    if (run.status === 'succeeded' && evs.every((e) => e.success)) successCount += 1;
    if (run.status === 'denied' || evs.some((e) => e.policyEvents.some(isViolation))) {
      policyViolationCount += 1;
    }
    if (evs.some((e) => e.humanIntervention)) humanInterventionCount += 1;
    if (evs.length > 0) sumEvalScore += Math.min(...evs.map((e) => e.qualityScore));
  }

  return buildAutonomyEvidence({
    sampleCount: runs.length,
    successCount,
    policyViolationCount,
    humanInterventionCount,
    sumEvalScore,
    costs: runs.map((e) => e.cost.units),
  });
}
