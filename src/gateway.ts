/**
 * Execution Gateway — reconciled into aion-runtime (NOT a second gateway).
 *
 * Earlier multi-provider gateway concepts (routing, approvals, cost/latency/
 * outcome logging) become this HTTP surface on the Runtime host. Products and
 * external workers submit work here; Core decides; Data persists; adapters
 * execute. See Notion Progress Assessment (Sep 2026): "reconcile into Runtime,
 * do not rebuild."
 *
 * Routes:
 *   POST /v1/commands                     — submit governed work
 *                                         (capability or serviceKey)
 *   POST /v1/proof/fake-ghl/seed-appointment — proof-only human-book sim (fake+AION_PROOF)
 *   POST /v1/missions/run                 — Mission 004 multi-step orchestration
 *   GET  /v1/missions                     — Mission 006 tenant mission list
 *   GET  /v1/actors                       — tenant's registered agents for operator launch
 *   GET  /v1/registry/agents              — AIO-44 Agent Identity Registry list (+ SIS completeness)
 *   GET  /v1/registry/agents/:actorId     — AIO-44 registry entry detail
 *   PUT  /v1/registry/agents              — AIO-44 register / update agent
 *   POST /v1/registry/agents/:id/revoke   — AIO-44 set revocation_state=revoked
 *   POST /v1/registry/agents/:id/suspend  — AIO-44 set revocation_state=suspended
 *   POST /v1/registry/agents/:id/reactivate — AIO-44 set revocation_state=active
 *   GET  /v1/registry/review              — AIO-44 SIS-AG-10 governance review
 *   GET  /v1/registry/inventory           — AIO-44 SIS-AG-02 inventory export
 *   GET  /v1/assurance/catalog            — AIO-47 Continuous Assurance check catalog
 *   POST /v1/assurance/run                — AIO-47 run prototype connectors (CA-AG/RV/RT)
   *   GET  /v1/assurance/evidence           — AIO-47 list recent AssuranceEvidence
 *   POST /v1/rooms                        — open a shared human/agent room
 *   POST /v1/rooms/:roomId/join           — join an open room in this tenant
 *   POST /v1/rooms/:roomId/members        — admit a member
 *   POST /v1/rooms/:roomId/enter          — mark the actor present
 *   POST /v1/rooms/:roomId/leave          — mark the actor absent
 *   POST /v1/rooms/:roomId/posts          — say, handoff, or decision
 *   GET  /v1/rooms/:roomId                — room, members, presence, timeline
 *   GET  /v1/rooms/:roomId/attention      — mentions and addressed handoffs
 *   GET  /v1/missions/:missionId          — Mission 006 mission detail (tenant-gated)
 *   PATCH /v1/missions/:missionId         — close / update mission status + metadata
 *                                         (OL-001 terminal outcomes / visible waivers)
 *   GET  /v1/missions/:missionId/economics — Mission 005 economics rollup
 *   GET  /v1/economics                    — Mission 005 scope/holding rollup
 *   GET  /v1/runs/:runId                  — fetch run state
 *   GET  /v1/approvals                    — Mission 006 tenant approval queue
 *   POST /v1/approvals/:approvalId/decision — human gate decision
 *   GET  /v1/executions                   — Mission 006 recent tenant executions
 *   GET  /v1/executions/:executionId      — canonical Execution Object
 *   GET  /v1/executions/by-run/:runId     — Execution Object by run
 *   GET  /v1/executions/by-root/:rootId   — lineage tree under a root
 *   GET  /v1/services                     — list Service Catalog (?status=)
 *   GET  /v1/services/:serviceKey         — fetch one catalog service
 *   POST /v1/evaluations                  — Mission 007 record EvaluationResult
 *   GET  /v1/evaluations/:evaluationId    — Mission 007 fetch evaluation
 *   GET  /v1/executions/:id/evaluation    — Mission 007 evaluation by execution
 *   GET  /v1/scorecards                   — Mission 007 performance scorecards
 *   GET  /v1/routing/recommend            — Mission 007 recommendation-only route
 *   POST /v1/routing/override             — Mission 007 manual override (inspect/recommend)
 *   POST /v1/autonomy/evaluate            — Mission 008 dry-run eligible level
 *   POST /v1/autonomy/promote             — Mission 008 create/activate grant
 *   POST /v1/autonomy/demote              — Mission 008 revoke / lower grant
 *   GET  /v1/autonomy/grants              — Mission 008 list grants
 *   GET  /v1/autonomy/grants/:grantId     — Mission 008 fetch grant
 *   GET  /v1/side-effects                 — Mission 009 list external side-effects
 *   GET  /v1/side-effects/:id             — Mission 009 fetch side-effect
 *   POST /v1/implementations              — IE-001 create ImplementationCase
 *   GET  /v1/implementations              — IE-001 list cases (tenant)
 *   GET  /v1/implementations/:caseId      — IE-001 fetch case
 *   POST /v1/implementations/:caseId/intake — IE-001 complete intake + qualify
 *   POST /v1/implementations/:caseId/blueprint — IE-001 draft/edit blueprint
 *   POST /v1/implementations/:caseId/blueprint/approve — IE-001 approve blueprint
 *   POST /v1/implementations/:caseId/provisioning/start — IE-002 start provisioning
 *   POST /v1/implementations/:caseId/provisioning/steps/:key — IE-002 update step
 *   POST /v1/implementations/:caseId/provisioning/steps/:key/probe — IE-002 readiness probe
 *   POST /v1/implementations/:caseId/activation/ready — IE-002 mark activation_ready
 *   POST /v1/implementations/:caseId/activate — IE-002 human activate → active
 *   POST /v1/outcomes                     — create durable business outcome
 *   GET  /v1/outcomes/:outcomeId          — fetch outcome
 *   GET  /v1/outcomes?runId=|missionId=   — list outcomes by run or mission
 *   PATCH /v1/outcomes/:outcomeId         — update outcome as reality resolves
 *   POST /v1/revenue-sessions             — create opaque revenue session
 *   GET  /v1/revenue-sessions/:sessionId  — fetch revenue session
 *   PUT  /v1/revenue-sessions/:sessionId  — checkpoint / finalize (revision)
 *   GET  /v1/revenue-sessions?status=     — list active ids or finalized records
 */
import type { IncomingMessage } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { handleConnectorRoute, isConnectorRoute } from './interop/connector-gateway.js';
import { bindRequestTenant, enterRequestTenant } from './tenant-context.js';
import {
  Actor,
  ApprovalDecision,
  ApprovalStatus,
  AuthorizationRequest,
  Capability,
  EconomicsScopeDims,
  EvaluationId,
  EvaluationResult,
  ExecutionId,
  Mission,
  MissionId,
  MissionStatus,
  OutcomeId,
  OutcomeStatus,
  RoutingOverride,
  RunId,
  ServiceKey,
  Workflow,
  createEvaluationResult,
  createExecutionObject,
  createMission,
  createWorkflow,
  createAutonomyGrant,
  computeEligibleAutonomyLevel,
  demoteAutonomyLevel,
  buildAutonomyEvidence,
  AutonomyGrant,
  AutonomyGrantId,
  ImplementationCase,
  ImplementationCaseId,
  ImplementationIntake,
  ImplementationPackage,
  ProvisioningStepKey,
  ProvisioningStepStatus,
  SolutionBlueprint,
  activateImplementation,
  applyIntake,
  approveBlueprint,
  attachBlueprintDraft,
  createImplementationCase,
  draftBlueprintFromCase,
  markActivationReady,
  startProvisioning,
  updateProvisioningStep,
  isAionError,
  newCommandId,
  newCorrelationId,
  newExecutionId,
  newRequestId,
  newRunId,
  recommendRoute,
  registryAllowsExecution,
  type AgentActor,
  type ApprovalRequest,
  type ExecutionObject,
  type ExecutionResult,
  type AutonomyEnvironment,
  type CommandInput,
  type RiskLevel,
  type Run,
  type MissionOrchestrationResult,
  type OrchestrationResult,
  type MissionStepResult,
} from '@aion/core';
import { isDataError, toOutcomeReference } from '@aion/data';
import type { ControlPlane } from './control-plane.js';
import type { Logger } from './logger.js';
import type { Principal } from './auth/types.js';
import type { AuthDenied } from './auth/authenticate.js';
import { assertPrincipalTenantAccess } from './auth/authenticate.js';
import { authenticateGatewayRequest } from './auth/keycloak-gateway.js';
import {
  resolveDurableActor,
  resolveApproverActor,
} from './auth/resolve-actor.js';
import { resolveDecisionIdentity } from './auth/decision-identity.js';
import {
  deploymentAutonomyEnvironment,
  grantHasIssuer,
  issuerMetadata,
  resolveGrantScope,
  withoutRuntimeOnlyMetadata,
  type GrantScope,
} from './autonomy-authority.js';
import {
  mayReplay,
  mayUseMission,
  ownsRun,
  rewrites,
  separatesTenants,
  submitterTenant,
} from './tenant-boundary.js';
import { RequestIdInUseError } from './request-claims.js';
import { ownsParkedExecution, mayAttachTo } from './execution-identity.js';
import {
  attachAgentTrustScore,
  isTerminalExecutionStatus,
  persistExecutionWithTrustScore,
} from './trust-score.js';
import {
  exportRegistryInventory,
  getRegistryAgent,
  listRegistryAgents,
  reactivateRegistryAgent,
  reviewRegistry,
  revokeRegistryAgent,
  suspendRegistryAgent,
  upsertRegistryAgent,
} from './registry.js';
import {
  sharedFakeGhlBackend,
  sharedFakeTwentyBackend,
} from './adapters/ghl/fake-ghl-backend.js';
import {
  getAssuranceCatalog,
  listAssuranceEvidence,
  runAssurance,
} from './assurance.js';
import {
  admitRoomMember,
  enterRoom,
  joinRoom,
  leaveRoom,
  openRoom,
  postToRoom,
  readRoom,
  roomAttention,
} from './rooms.js';

/** Per-request principal bound at the gateway identity boundary. */
const principalContext = new AsyncLocalStorage<Principal | null>();

export interface GatewayResponse {
  status: number;
  body: unknown;
}

/**
 * Single-process coalescing for concurrent POSTs that share a requestId.
 * Between awaits JS runs to completion, so get-or-create on this Map closes
 * the check-then-act race left by getByRequestId under Promise.all.
 * Across processes the database decides: see request-claims.ts.
 */
const inflightSubmits = new Map<string, Promise<void>>();

/**
 * Persist a durable business Outcome (Data-owned) and project it to Core's
 * OutcomeReference. Execution *results* stay distinct from *outcomes*
 * (principle #6); Runtime only seeds a pending/failed outcome seed so the
 * Execution Object can expose a stable outcomeId across restarts.
 */
async function seedDurableOutcome(
  cp: ControlPlane,
  input: {
    runId: Run['runId'];
    missionId?: Run['missionId'];
    status: 'completed' | 'failed';
    outcomeSummary?: string;
  },
): Promise<{ outcomeId: string; outcomeReference: ReturnType<typeof toOutcomeReference> }> {
  const outcome = await cp.dataLayer.outcomes.create({
    runId: input.runId,
    ...(input.missionId ? { missionId: input.missionId } : {}),
    status: input.status === 'failed' ? 'failed' : 'pending',
    ...(input.outcomeSummary
      ? { metadata: { summary: input.outcomeSummary } }
      : {}),
  });
  return {
    outcomeId: outcome.outcomeId,
    outcomeReference: toOutcomeReference(outcome),
  };
}

/**
 * Operator Loop v1 — stamp the approval with the execution it gates, the
 * caller tenant, and the mission, so an approval row alone answers "what did
 * this decision cause". Core's ApprovalGate accepts this binding but the
 * orchestrator does not pass it; fill only fields that are still missing.
 */
async function bindApprovalToExecution(
  cp: ControlPlane,
  approval: ApprovalRequest,
  binding: { executionId?: string; tenantId?: string; missionId?: string },
): Promise<ApprovalRequest> {
  const patch: Partial<ApprovalRequest> = {
    ...(!approval.executionId && binding.executionId
      ? { executionId: binding.executionId as ApprovalRequest['executionId'] }
      : {}),
    ...(!approval.tenantId && binding.tenantId ? { tenantId: binding.tenantId } : {}),
    ...(!approval.missionId && binding.missionId
      ? { missionId: binding.missionId as ApprovalRequest['missionId'] }
      : {}),
  };
  if (Object.keys(patch).length === 0) return approval;
  const bound: ApprovalRequest = { ...approval, ...patch };
  await cp.dataLayer.approvals.save(bound);
  return bound;
}

/**
 * Operator Loop v1 — a failed execution must say why on the Execution Object
 * itself (the error was previously only on the `execution.failed` event).
 */
function failureAuditEntry(
  status: string,
  result: ExecutionResult | undefined,
  at: string,
): ExecutionObject['auditTrace'] {
  if (status !== 'failed') return [];
  return [
    {
      at: result?.completedAt ?? at,
      event: 'execution.failed',
      detail: result?.error
        ? { executor: result.executor, error: result.error }
        : { executor: result?.executor ?? null, error: { code: 'no_error_reported' } },
    },
  ];
}

function jsonError(status: number, code: string, message: string): GatewayResponse {
  return { status, body: { error: code, message } };
}

function authDeniedResponse(denied: AuthDenied): GatewayResponse {
  return jsonError(denied.status, denied.code, denied.message);
}

/** Default max JSON body for gateway mutations (1 MiB). */
const MAX_GATEWAY_BODY_BYTES = Number(
  process.env.AION_GATEWAY_MAX_BODY_BYTES ?? 1_048_576,
);

class GatewayBodyTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`request body exceeds ${maxBytes} bytes`);
    this.name = 'GatewayBodyTooLargeError';
    this.maxBytes = maxBytes;
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_GATEWAY_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  let oversized = false;
  for await (const chunk of req) {
    if (oversized) continue;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      // Stop buffering but finish reading so the handler can return 413.
      oversized = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buf);
  }
  if (oversized) {
    throw new GatewayBodyTooLargeError(maxBytes);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw) as unknown;
}

/**
 * Handle an Execution Gateway request. Returns null when the path is not a
 * gateway route (caller should fall through to health/404).
 */
export async function handleGatewayRequest(
  method: string,
  url: string,
  req: IncomingMessage,
  cp: ControlPlane,
  logger: Logger,
): Promise<GatewayResponse | null> {
  const path = url.split('?')[0] ?? url;
  const connectorPath = isConnectorRoute(path);

  try {
    const auth = await authenticateGatewayRequest(req, cp.auth, cp.keycloakVerifier);
    if (!auth.ok) return authDeniedResponse(auth);
    const principal = auth.principal;
    principalContext.enterWith(principal);
    // Tenant RLS scope: the tenant header, only when the principal may act in it.
    const headerTenant = callerTenantId(req);
    const headerDenied = assertPrincipalTenantAccess(principal, headerTenant, { requireTenant: false });
    enterRequestTenant(headerDenied ? undefined : headerTenant);

    const confined = !!principal && (cp.connectorRestrictedPrincipalIds?.includes(principal.principalId) ?? false);
    if (confined && !connectorPath) return jsonError(403,'connector_route_only','connector principal restricted to connector routes');
    if (connectorPath) {
      if (!cp.connectorGateway) return jsonError(404,'connector_gateway_disabled','connector gateway unavailable');
      if (!confined || cp.auth.mode !== 'required') return jsonError(403,'connector_denied','connector admission denied');
      const tenantHeader = req.headers['x-aion-tenant-id'];
      if (typeof tenantHeader !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(tenantHeader) ||
          tenantHeader.trim() !== tenantHeader || Array.isArray(req.headers.authorization)) {
        return jsonError(403,'connector_denied','connector admission denied');
      }
      return await handleConnectorRoute(method,url,cp.connectorGateway,principal,async()=>{
        if (typeof req.headers['content-type'] !== 'string' ||
            req.headers['content-type'].split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          return undefined;
        }
        return readJsonBody(req,4096);
      });
    }

    // Every other route: a principal may only name its own tenants.
    if (headerDenied) return authDeniedResponse(headerDenied);

    if (method === 'POST' && path === '/v1/commands') {
      return await submitCommand(await readJsonBody(req), cp, logger, principal, req);
    }

    if (method === 'POST' && path === '/v1/proof/fake-ghl/seed-appointment') {
      return await seedFakeGhlAppointment(await readJsonBody(req), logger, req);
    }

    if (method === 'POST' && path === '/v1/missions/run') {
      return await runMission(await readJsonBody(req), cp, logger, principal, req);
    }

    if (method === 'GET' && path === '/v1/missions') {
      return await listMissions(cp, req);
    }

    if (method === 'GET' && path === '/v1/actors') {
      return await listTenantAgents(cp, req);
    }

    if (method === 'GET' && path === '/v1/registry/agents') {
      return await listRegistryAgents(cp, req, principal);
    }
    if (method === 'PUT' && path === '/v1/registry/agents') {
      return await upsertRegistryAgent(await readJsonBody(req), cp, req, principal);
    }
    if (method === 'GET' && path === '/v1/registry/review') {
      return await reviewRegistry(cp, req, principal, url);
    }
    if (method === 'GET' && path === '/v1/registry/inventory') {
      return await exportRegistryInventory(cp, req, principal);
    }

    if (method === 'GET' && path === '/v1/assurance/catalog') {
      return await getAssuranceCatalog();
    }
    if (method === 'POST' && path === '/v1/assurance/run') {
      return await runAssurance(await readJsonBody(req), cp, req, principal);
    }
    if (method === 'GET' && path === '/v1/assurance/evidence') {
      return await listAssuranceEvidence(cp, req, principal, url);
    }

    if (method === 'POST' && path === '/v1/rooms') {
      return await openRoom(await readJsonBody(req), cp, req, principal);
    }
    const roomAttentionMatch = /^\/v1\/rooms\/([^/]+)\/attention$/.exec(path);
    if (method === 'GET' && roomAttentionMatch) {
      return await roomAttention(
        decodeURIComponent(roomAttentionMatch[1]!),
        cp,
        req,
        principal,
        url,
      );
    }
    const roomJoinMatch = /^\/v1\/rooms\/([^/]+)\/join$/.exec(path);
    if (method === 'POST' && roomJoinMatch) {
      return await joinRoom(
        decodeURIComponent(roomJoinMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
        principal,
      );
    }
    const roomMembersMatch = /^\/v1\/rooms\/([^/]+)\/members$/.exec(path);
    if (method === 'POST' && roomMembersMatch) {
      return await admitRoomMember(
        decodeURIComponent(roomMembersMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
        principal,
      );
    }
    const roomEnterMatch = /^\/v1\/rooms\/([^/]+)\/enter$/.exec(path);
    if (method === 'POST' && roomEnterMatch) {
      return await enterRoom(
        decodeURIComponent(roomEnterMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
        principal,
      );
    }
    const roomLeaveMatch = /^\/v1\/rooms\/([^/]+)\/leave$/.exec(path);
    if (method === 'POST' && roomLeaveMatch) {
      return await leaveRoom(
        decodeURIComponent(roomLeaveMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
        principal,
      );
    }
    const roomPostsMatch = /^\/v1\/rooms\/([^/]+)\/posts$/.exec(path);
    if (method === 'POST' && roomPostsMatch) {
      return await postToRoom(
        decodeURIComponent(roomPostsMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
        principal,
      );
    }
    const roomMatch = /^\/v1\/rooms\/([^/]+)$/.exec(path);
    if (method === 'GET' && roomMatch) {
      return await readRoom(decodeURIComponent(roomMatch[1]!), cp, req, principal, url);
    }

    const registryAgentMatch = /^\/v1\/registry\/agents\/([^/]+)$/.exec(path);
    if (method === 'GET' && registryAgentMatch) {
      return await getRegistryAgent(
        decodeURIComponent(registryAgentMatch[1]!),
        cp,
        req,
        principal,
      );
    }
    const registryRevokeMatch = /^\/v1\/registry\/agents\/([^/]+)\/revoke$/.exec(path);
    if (method === 'POST' && registryRevokeMatch) {
      return await revokeRegistryAgent(
        decodeURIComponent(registryRevokeMatch[1]!),
        cp,
        req,
        principal,
      );
    }
    const registrySuspendMatch = /^\/v1\/registry\/agents\/([^/]+)\/suspend$/.exec(path);
    if (method === 'POST' && registrySuspendMatch) {
      return await suspendRegistryAgent(
        decodeURIComponent(registrySuspendMatch[1]!),
        cp,
        req,
        principal,
      );
    }
    const registryReactivateMatch =
      /^\/v1\/registry\/agents\/([^/]+)\/reactivate$/.exec(path);
    if (method === 'POST' && registryReactivateMatch) {
      return await reactivateRegistryAgent(
        decodeURIComponent(registryReactivateMatch[1]!),
        cp,
        req,
        principal,
      );
    }

    if (method === 'GET' && path === '/v1/economics') {
      return await getScopeEconomics(url, cp, req);
    }

    const missionEconomicsMatch = /^\/v1\/missions\/([^/]+)\/economics$/.exec(path);
    if (method === 'GET' && missionEconomicsMatch) {
      return await getMissionEconomics(
        decodeURIComponent(missionEconomicsMatch[1]!),
        cp,
        req,
      );
    }

    const missionMatch = /^\/v1\/missions\/([^/]+)$/.exec(path);
    if (method === 'GET' && missionMatch) {
      return await getMission(decodeURIComponent(missionMatch[1]!), cp, req);
    }
    if (method === 'PATCH' && missionMatch) {
      return await patchMission(
        decodeURIComponent(missionMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }

    if (method === 'GET' && path === '/v1/services') {
      const statusParam = new URL(url, 'http://localhost').searchParams.get('status');
      const status =
        statusParam === 'all' || statusParam === 'deprecated' || statusParam === 'active'
          ? statusParam
          : 'active';
      return await listServices(cp, status);
    }

    const serviceMatch = /^\/v1\/services\/([^/]+)$/.exec(path);
    if (method === 'GET' && serviceMatch) {
      return await getService(decodeURIComponent(serviceMatch[1]!), cp);
    }

    const runMatch = /^\/v1\/runs\/([^/]+)$/.exec(path);
    if (method === 'GET' && runMatch) {
      return await getRun(runMatch[1]!, cp, principal, req);
    }

    if (method === 'GET' && path === '/v1/approvals') {
      return await listApprovals(url, cp, req);
    }

    const approvalMatch = /^\/v1\/approvals\/([^/]+)\/decision$/.exec(path);
    if (method === 'POST' && approvalMatch) {
      return await decideApproval(approvalMatch[1]!, await readJsonBody(req), cp, logger, principal, req);
    }

    if (method === 'GET' && path === '/v1/executions') {
      return await listRecentExecutions(url, cp, req);
    }

    if (method === 'POST' && path === '/v1/outcomes') {
      return await createOutcome(await readJsonBody(req), cp, req);
    }
    if (method === 'GET' && path === '/v1/outcomes') {
      return await listOutcomes(url, cp, req);
    }
    const outcomeMatch = /^\/v1\/outcomes\/([^/]+)$/.exec(path);
    if (method === 'GET' && outcomeMatch) {
      return await getOutcome(decodeURIComponent(outcomeMatch[1]!), cp, req);
    }
    if (method === 'PATCH' && outcomeMatch) {
      return await patchOutcome(
        decodeURIComponent(outcomeMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }

    if (path.startsWith('/v1/revenue-sessions') && separatesTenants(cp)) {
      return jsonError(
        403,
        'single_tenant_only',
        'revenue sessions do not record a tenant yet and are unavailable when several share a Runtime',
      );
    }
    if (method === 'POST' && path === '/v1/revenue-sessions') {
      return await createRevenueSession(await readJsonBody(req), cp);
    }
    if (method === 'GET' && path === '/v1/revenue-sessions') {
      return await listRevenueSessions(url, cp);
    }
    const revenueSessionMatch = /^\/v1\/revenue-sessions\/([^/]+)$/.exec(path);
    if (method === 'GET' && revenueSessionMatch) {
      return await getRevenueSession(decodeURIComponent(revenueSessionMatch[1]!), cp);
    }
    if (method === 'PUT' && revenueSessionMatch) {
      return await putRevenueSession(
        decodeURIComponent(revenueSessionMatch[1]!),
        await readJsonBody(req),
        cp,
      );
    }

    if (method === 'POST' && path === '/v1/evaluations') {
      return await createEvaluation(await readJsonBody(req), cp, req);
    }

    if (method === 'GET' && path === '/v1/scorecards') {
      return await getScorecards(url, cp, req);
    }

    if (method === 'GET' && path === '/v1/routing/recommend') {
      return await recommendRouting(url, cp, req);
    }

    if (method === 'POST' && path === '/v1/routing/override') {
      return await setRoutingOverride(await readJsonBody(req), cp, req);
    }

    if (method === 'POST' && path === '/v1/autonomy/evaluate') {
      return await evaluateAutonomyEligibility(await readJsonBody(req), cp, req);
    }
    if (method === 'POST' && path === '/v1/autonomy/promote') {
      return await promoteAutonomy(await readJsonBody(req), cp, req, principal);
    }
    if (method === 'POST' && path === '/v1/autonomy/demote') {
      return await demoteAutonomy(await readJsonBody(req), cp, req, principal);
    }
    if (method === 'GET' && path === '/v1/autonomy/grants') {
      return await listAutonomyGrants(url, cp, req);
    }
    const autonomyGrantMatch = /^\/v1\/autonomy\/grants\/([^/]+)$/.exec(path);
    if (method === 'GET' && autonomyGrantMatch) {
      return await getAutonomyGrant(
        decodeURIComponent(autonomyGrantMatch[1]!),
        cp,
        req,
      );
    }

    if (method === 'GET' && path === '/v1/side-effects') {
      return await listSideEffects(url, cp, req);
    }
    const sideEffectMatch = /^\/v1\/side-effects\/([^/]+)$/.exec(path);
    if (method === 'GET' && sideEffectMatch) {
      return await getSideEffect(decodeURIComponent(sideEffectMatch[1]!), cp, req);
    }

    if (method === 'POST' && path === '/v1/implementations') {
      return await createImplementation(await readJsonBody(req), cp, req);
    }
    if (method === 'GET' && path === '/v1/implementations') {
      return await listImplementations(url, cp, req);
    }
    const implApproveMatch =
      /^\/v1\/implementations\/([^/]+)\/blueprint\/approve$/.exec(path);
    if (method === 'POST' && implApproveMatch) {
      return await approveImplementationBlueprint(
        decodeURIComponent(implApproveMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }
    const implBlueprintMatch =
      /^\/v1\/implementations\/([^/]+)\/blueprint$/.exec(path);
    if (method === 'POST' && implBlueprintMatch) {
      return await upsertImplementationBlueprint(
        decodeURIComponent(implBlueprintMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }
    const implIntakeMatch = /^\/v1\/implementations\/([^/]+)\/intake$/.exec(path);
    if (method === 'POST' && implIntakeMatch) {
      return await submitImplementationIntake(
        decodeURIComponent(implIntakeMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }
    const implProvStartMatch =
      /^\/v1\/implementations\/([^/]+)\/provisioning\/start$/.exec(path);
    if (method === 'POST' && implProvStartMatch) {
      return await startImplementationProvisioning(
        decodeURIComponent(implProvStartMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }
    const implStepProbeMatch =
      /^\/v1\/implementations\/([^/]+)\/provisioning\/steps\/([^/]+)\/probe$/.exec(
        path,
      );
    if (method === 'POST' && implStepProbeMatch) {
      return await probeImplementationProvisioningStep(
        decodeURIComponent(implStepProbeMatch[1]!),
        decodeURIComponent(implStepProbeMatch[2]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }
    const implStepMatch =
      /^\/v1\/implementations\/([^/]+)\/provisioning\/steps\/([^/]+)$/.exec(path);
    if (method === 'POST' && implStepMatch) {
      return await updateImplementationProvisioningStep(
        decodeURIComponent(implStepMatch[1]!),
        decodeURIComponent(implStepMatch[2]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }
    const implActReadyMatch =
      /^\/v1\/implementations\/([^/]+)\/activation\/ready$/.exec(path);
    if (method === 'POST' && implActReadyMatch) {
      return await markImplementationActivationReady(
        decodeURIComponent(implActReadyMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }
    const implActivateMatch = /^\/v1\/implementations\/([^/]+)\/activate$/.exec(path);
    if (method === 'POST' && implActivateMatch) {
      return await activateImplementationCase(
        decodeURIComponent(implActivateMatch[1]!),
        await readJsonBody(req),
        cp,
        req,
      );
    }
    const implMatch = /^\/v1\/implementations\/([^/]+)$/.exec(path);
    if (method === 'GET' && implMatch) {
      return await getImplementation(decodeURIComponent(implMatch[1]!), cp, req);
    }

    const evaluationMatch = /^\/v1\/evaluations\/([^/]+)$/.exec(path);
    if (method === 'GET' && evaluationMatch) {
      return await getEvaluation(decodeURIComponent(evaluationMatch[1]!), cp, req);
    }

    const exeEvalMatch = /^\/v1\/executions\/([^/]+)\/evaluation$/.exec(path);
    if (method === 'GET' && exeEvalMatch) {
      return await getEvaluationByExecution(
        decodeURIComponent(exeEvalMatch[1]!),
        cp,
        req,
      );
    }

    const exeByRootMatch = /^\/v1\/executions\/by-root\/([^/]+)$/.exec(path);
    if (method === 'GET' && exeByRootMatch) {
      return await getExecutionsByRoot(exeByRootMatch[1]!, cp, req);
    }

    const exeMatch = /^\/v1\/executions\/([^/]+)$/.exec(path);
    if (method === 'GET' && exeMatch) {
      return await getExecution(exeMatch[1]!, cp, req);
    }

    const exeByRunMatch = /^\/v1\/executions\/by-run\/([^/]+)$/.exec(path);
    if (method === 'GET' && exeByRunMatch) {
      return await getExecutionByRun(exeByRunMatch[1]!, cp, req);
    }
  } catch (err) {
    if (err instanceof GatewayBodyTooLargeError) {
      return jsonError(413, 'payload_too_large', err.message);
    }
    if (err instanceof SyntaxError) {
      return jsonError(400, 'invalid_json', 'request body must be valid JSON');
    }
    // Connector errors must never expose arbitrary URL refs, SQL or credential data.
    if (connectorPath) return jsonError(503,'connector_unavailable','connector gateway unavailable');
    // Map domain errors so approval retries / illegal transitions do not look
    // like opaque 500s (Mission 001 PASS C/D: second decision must fail closed).
    if (isAionError(err)) {
      const status =
        err.code === 'INVALID_STATE_TRANSITION'
          ? 409
          : err.code === 'NOT_FOUND'
            ? 404
            : err.code === 'PERMISSION_DENIED'
              ? 403
              : err.code === 'VALIDATION'
                ? 400
                : 500;
      logger.error('gateway_domain_error', {
        operation: `${method} ${path}`,
        code: err.code,
        error: err.message,
      });
      return jsonError(status, err.code.toLowerCase(), err.message);
    }
    if (isDataError(err)) {
      const status =
        err.code === 'NOT_FOUND'
          ? 404
          : err.code === 'CONCURRENCY'
            ? 409
            : err.code === 'MAPPING'
              ? 400
              : 500;
      logger.error('gateway_data_error', {
        operation: `${method} ${path}`,
        code: err.code,
        error: err.message,
      });
      return jsonError(status, err.code.toLowerCase(), err.message);
    }
    logger.error('gateway_error', {
      operation: `${method} ${path}`,
      error: err instanceof Error ? err.message : 'unknown',
    });
    return jsonError(
      500,
      'internal_error',
      err instanceof Error ? err.message : 'unknown error',
    );
  }

  return null;
}

async function submitCommand(
  body: unknown,
  cp: ControlPlane,
  logger: Logger,
  principal: Principal | null,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'command body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;

  const actorParsed = Actor.safeParse(raw.actor);
  if (!actorParsed.success) {
    return jsonError(400, 'invalid_actor', 'actor must satisfy the Core Actor contract');
  }
  let actor = actorParsed.data;

  if (typeof raw.name !== 'string' || raw.name.length < 1) {
    return jsonError(400, 'invalid_name', 'name is required');
  }

  // Prefer Service Catalog resolution (serviceKey → capability). Direct
  // capability remains for smoke / low-level callers.
  let cap: Capability;
  let catalogServiceKey: string | undefined;
  let catalogRisk: RiskLevel | undefined;
  let catalogWorkflowId: string | undefined;
  let catalogApprovalRequired = false;
  let catalogRequiredPermissions: Capability[] = [];
  let catalogService: Awaited<ReturnType<typeof cp.dataLayer.services.getByKey>> | undefined;

  if (typeof raw.serviceKey === 'string' && raw.serviceKey.length > 0) {
    const keyParsed = ServiceKey.safeParse(raw.serviceKey);
    if (!keyParsed.success) {
      return jsonError(
        400,
        'invalid_service_key',
        'serviceKey must be name@version, e.g. revenue.lead.research@1',
      );
    }
    const service = await cp.dataLayer.services.getByKey(keyParsed.data);
    if (!service) {
      return jsonError(404, 'service_not_found', `service ${keyParsed.data} not in catalog`);
    }
    if (service.status !== 'active') {
      return jsonError(409, 'service_deprecated', `service ${keyParsed.data} is deprecated`);
    }
    if (typeof raw.capability === 'string' && raw.capability.length > 0) {
      const direct = Capability.safeParse(raw.capability);
      if (direct.success && direct.data !== service.capability) {
        return jsonError(
          400,
          'capability_mismatch',
          `capability ${direct.data} does not match service ${service.serviceKey} → ${service.capability}`,
        );
      }
    }
    cap = service.capability;
    catalogServiceKey = service.serviceKey;
    catalogRisk = service.riskLevel;
    catalogWorkflowId = service.workflowId;
    catalogApprovalRequired = service.approvalRequired === true;
    catalogRequiredPermissions = [...service.requiredPermissions];
    catalogService = service;
  } else {
    const capParsed = Capability.safeParse(raw.capability);
    if (!capParsed.success) {
      return jsonError(
        400,
        'invalid_capability',
        'capability or serviceKey is required (prefer serviceKey)',
      );
    }
    cap = capParsed.data;
  }

  // Identity plane: durable Actor grants win over body self-assertion.
  const resolved = await resolveDurableActor(cp, actor, principal, cp.auth.mode);
  if (!resolved.ok) return authDeniedResponse(resolved);
  actor = resolved.actor;

  // Operator Loop: a human/system actor carries no tenant of its own, so the
  // caller's x-aion-tenant-id — which must be within the Principal's bound
  // tenants — becomes the execution's (and so the approval's) tenant. Agents
  // keep their own actor.tenantId (Mission 003); no header means no tenant, as
  // before.
  let submitterTenantId: string | undefined;
  if (actor.actorType !== 'agent') {
    submitterTenantId = submitterTenant(principal, callerTenantId(req));
    const tenantDenied = assertPrincipalTenantAccess(principal, submitterTenantId, {
      requireTenant: separatesTenants(cp),
    });
    if (tenantDenied) return authDeniedResponse(tenantDenied);
    bindRequestTenant(submitterTenantId);
  }

  const workTenantId =
    actor.actorType === 'agent' ? (actor as AgentActor).tenantId : submitterTenantId;
  if (typeof raw.missionId === 'string' && !(await mayUseMission(cp, workTenantId, raw.missionId))) {
    return missionDeniedResponse(raw.missionId);
  }

  // Catalog contract: requiredPermissions are deny-by-default grants the caller
  // must hold (in addition to the resolved capability itself).
  if (catalogServiceKey && catalogRequiredPermissions.length > 0) {
    const grants = new Set(actor.permissions.map(String));
    const missing = catalogRequiredPermissions.filter((p) => !grants.has(String(p)));
    if (missing.length > 0) {
      return jsonError(
        403,
        'permission_denied',
        `actor lacks requiredPermissions for ${catalogServiceKey}: ${missing.join(', ')}`,
      );
    }
  }

  // Mission 003: Runtime decides ALLOW / DENY / REQUIRE_APPROVAL. Never trusts
  // agent self-claims for tenant, identity, or serviceKey authority.
  let autonomyGrant: AutonomyGrant | undefined;
  if (actor.actorType === 'agent') {
    const agent = actor as AgentActor;
    if (!agent.tenantId) {
      return jsonError(
        403,
        'tenant_required',
        'agent-driven commands require actor.tenantId (Mission 003 isolation)',
      );
    }
    // Durable agent tenant (never the body's claim) scopes this command's rows.
    bindRequestTenant(agent.tenantId);
    const claimedAgentId =
      typeof raw.claimedAgentId === 'string' ? raw.claimedAgentId : agent.agentId;
    const resourceTenantId =
      typeof raw.resourceTenantId === 'string' ? raw.resourceTenantId : undefined;
    const authReq = AuthorizationRequest.parse({
      agentId: claimedAgentId,
      ...(agent.agentUri ? { agentUri: agent.agentUri } : {}),
      tenantId: agent.tenantId,
      ...(agent.companyId ? { companyId: agent.companyId } : {}),
      ...(catalogServiceKey ? { serviceKey: catalogServiceKey } : {}),
      capability: cap,
      action: 'invoke',
      permissions: agent.permissions.map(String),
      ...(resourceTenantId ? { resourceTenantId } : {}),
      ...(typeof raw.approvalId === 'string' ? { approvalId: raw.approvalId } : {}),
      ...(typeof raw.riskLevel === 'string'
        ? { riskLevel: raw.riskLevel }
        : catalogRisk
          ? { riskLevel: catalogRisk }
          : {}),
    });
    let approval;
    if (typeof raw.approvalId === 'string') {
      approval = await cp.dataLayer.approvals.get(raw.approvalId as never);
    }
    const environment: AutonomyEnvironment =
      cp.auth.mode === 'required'
        ? deploymentAutonomyEnvironment(cp)
        : parseEnvironment(raw.environment);
    autonomyGrant =
      catalogServiceKey
        ? await cp.dataLayer.autonomyGrants.getActive({
            tenantId: agent.tenantId,
            agentId: agent.agentId,
            environment,
            serviceKey: catalogServiceKey,
          })
        : undefined;
    if (!autonomyGrant) {
      autonomyGrant = await cp.dataLayer.autonomyGrants.getActive({
        tenantId: agent.tenantId,
        agentId: agent.agentId,
        environment,
        capability: String(cap),
      });
    }
    if (cp.auth.mode === 'required' && autonomyGrant && !grantHasIssuer(autonomyGrant)) {
      autonomyGrant = undefined;
    }
    const authz = cp.policyEngine.authorize(authReq, {
      actor,
      ...(approval ? { approval } : {}),
      ...(catalogServiceKey ? { resolvedServiceKey: catalogServiceKey } : {}),
      ...(autonomyGrant ? { autonomyGrant } : {}),
      ...(raw.manualAutonomyDemote === true ? { manualAutonomyDemote: true } : {}),
      // AIO-44: production auth requires complete SIS-AG-02 for Execute-tier.
      ...(cp.auth.mode === 'required' ? { requireRegistryCompleteness: true } : {}),
    });
    if (authz.decision === 'DENY') {
      // Persist a denied Execution Object so Mission 005 economics can count
      // policy denials (fail-closed still returns 403 to the caller).
      const now = new Date().toISOString();
      const deniedRun: Run = {
        runId: newRunId(),
        requestId:
          typeof raw.requestId === 'string' && raw.requestId.length > 0
            ? (raw.requestId as Run['requestId'])
            : newRequestId(),
        ...(typeof raw.missionId === 'string'
          ? { missionId: raw.missionId as Run['missionId'] }
          : {}),
        commandId: newCommandId(),
        actorId: actor.actorId,
        state: 'denied',
        ...(typeof raw.riskLevel === 'string'
          ? { riskLevel: raw.riskLevel as RiskLevel }
          : catalogRisk
            ? { riskLevel: catalogRisk }
            : {}),
        correlationId: newCorrelationId(),
        createdAt: now,
        updatedAt: now,
      };
      await cp.dataLayer.runs.save(deniedRun);
      const deniedExe = createExecutionObject({
        run: deniedRun,
        agent,
        tenantId: agent.tenantId,
        companyId: agent.companyId,
        ventureId: agent.ventureId,
        projectId: agent.projectId,
        auditTrace: [
          {
            at: now,
            event: 'policy.denied',
            detail: { reason: authz.reason, decision: 'DENY' },
          },
        ],
        metadata: {
          denialReason: authz.reason,
          ...(catalogServiceKey ? { serviceKey: catalogServiceKey } : {}),
        },
      });
      // Force status denied (createExecutionObject maps from run.state already).
      const deniedScored = await persistExecutionWithTrustScore(
        (e) => cp.dataLayer.executions.save(e),
        (id) => cp.dataLayer.evaluations?.getByExecutionId?.(id as never),
        {
          execution: deniedExe,
          agent,
          authorizeDecision: 'DENY',
          policyDecision: authz,
          computedAt: now,
        },
      );
      logger.info('gateway_authorization_denied', {
        operation: 'POST /v1/commands',
        run_id: deniedRun.runId,
        execution_id: deniedScored.executionId,
        reason: authz.reason,
      });
      return {
        status: 403,
        body: {
          status: 'denied',
          error: 'authorization_denied',
          message: authz.reason,
          run: deniedRun,
          execution: deniedScored,
          decision: { decision: 'DENY', reason: authz.reason },
        },
      };
    }
    // REQUIRE_APPROVAL is still handled by the orchestrator / catalog gate below.
  }

  // Submit idempotency + single-process coalescing for concurrent same requestId.
  // Sequential retries hit the DB path; concurrent duplicates await the in-flight leader.
  const requestId =
    typeof raw.requestId === 'string' && raw.requestId.length > 0
      ? raw.requestId
      : undefined;

  const respondIdempotentReplay = async (
    existing: Awaited<ReturnType<typeof cp.dataLayer.runs.getByRequestId>> & object,
  ): Promise<GatewayResponse> => {
    if (!(await mayReplay(cp, workTenantId, actor.actorId, existing))) {
      return jsonError(409, 'request_id_in_use', 'requestId is already in use; send a new one');
    }
    const execution = await cp.dataLayer.executions.getByRunId(existing.runId);
    const approval =
      existing.approvalId != null
        ? await cp.dataLayer.approvals.get(existing.approvalId)
        : undefined;
    const status =
      existing.state === 'awaiting_approval'
        ? 'awaiting_approval'
        : existing.state === 'denied'
          ? 'denied'
          : existing.state === 'failed'
            ? 'failed'
            : existing.state === 'completed'
              ? 'completed'
              : existing.state === 'cancelled'
                ? 'cancelled'
                : 'in_progress';
    logger.info('gateway_command_idempotent_replay', {
      operation: 'POST /v1/commands',
      request_id: requestId,
      run_id: existing.runId,
      status,
    });
    return {
      status: status === 'denied' ? 403 : status === 'awaiting_approval' || status === 'in_progress' ? 202 : 200,
      body: {
        status,
        run: existing,
        execution: execution ?? null,
        ...(approval ? { approval } : {}),
        idempotentReplay: true,
        ...(catalogService
          ? {
              service: {
                serviceKey: catalogService.serviceKey,
                version: catalogService.version,
                riskLevel: catalogService.riskLevel,
                approvalRequired: catalogService.approvalRequired,
                requiredPermissions: catalogService.requiredPermissions,
                capability: catalogService.capability,
              },
            }
          : {}),
      },
    };
  };

  let releaseInflight: (() => void) | undefined;
  if (requestId) {
    const existing = await cp.dataLayer.runs.getByRequestId(requestId);
    if (existing) {
      return respondIdempotentReplay(existing);
    }

    const inflight = inflightSubmits.get(requestId);
    if (inflight) {
      await inflight.catch(() => undefined);
      const created = await cp.dataLayer.runs.getByRequestId(requestId);
      if (created) {
        return respondIdempotentReplay(created);
      }
      // Leader failed before persistence — fall through and create.
    } else {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      inflightSubmits.set(requestId, gate);
      releaseInflight = () => {
        inflightSubmits.delete(requestId);
        release();
      };
    }
  }

  try {
    if (!(await mayAttachTo(cp, workTenantId, raw.parentExecutionId, raw.rootExecutionId))) {
      return lineageDeniedResponse();
    }

    const metadata: Record<string, unknown> = {
      // Autonomy is attached below from the durable grant, never by the caller.
      ...withoutRuntimeOnlyMetadata(raw.metadata),
      ...(actor.actorType === 'agent' && (actor as AgentActor).tenantId
        ? { tenantId: (actor as AgentActor).tenantId }
        : {}),
      ...(submitterTenantId ? { tenantId: submitterTenantId } : {}),
      ...(catalogServiceKey ? { serviceKey: catalogServiceKey } : {}),
      ...(catalogApprovalRequired ? { approvalRequired: true } : {}),
      ...(catalogService
        ? {
            serviceVersion: catalogService.version,
            serviceRiskLevel: catalogService.riskLevel,
            serviceOwner: catalogService.owner,
          }
        : {}),
      ...(autonomyGrant ? { autonomyGrant } : {}),
      ...(raw.manualAutonomyDemote === true ? { manualAutonomyDemote: true } : {}),
      ...(typeof raw.approvalId === 'string' ? { approvalId: raw.approvalId } : {}),
    };
    // These fields are minted only by POST /v1/missions/run. A standalone
    // command must not forge a mission continuation after its gate is decided.
    delete metadata['operatorLoopContinuation'];
    delete metadata['missionOrchestration'];

    const commandTenantId =
      actor.actorType === 'agent'
        ? (actor as AgentActor).tenantId
        : submitterTenantId;

    // Always Runtime's own: a caller's executionId could name an existing record.
    const mintedExecutionId = newExecutionId();

    const input: CommandInput = {
      name: raw.name,
      actor,
      capability: cap,
      ...(typeof raw.requestId === 'string'
        ? { requestId: raw.requestId as CommandInput['requestId'] }
        : {}),
      ...(typeof raw.missionId === 'string'
        ? { missionId: raw.missionId as CommandInput['missionId'] }
        : {}),
      ...(typeof raw.workflowId === 'string'
        ? { workflowId: raw.workflowId as CommandInput['workflowId'] }
        : catalogWorkflowId
          ? { workflowId: catalogWorkflowId as CommandInput['workflowId'] }
          : {}),
      ...(typeof raw.toolId === 'string' ? { toolId: raw.toolId as CommandInput['toolId'] } : {}),
      ...(raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
        ? { payload: raw.payload as Record<string, unknown> }
        : {}),
      ...(typeof raw.riskLevel === 'string'
        ? { riskLevel: raw.riskLevel as RiskLevel }
        : catalogRisk
          ? { riskLevel: catalogRisk }
          : {}),
      executionId: mintedExecutionId,
      ...(typeof raw.parentExecutionId === 'string'
        ? { parentExecutionId: raw.parentExecutionId }
        : {}),
      ...(typeof raw.rootExecutionId === 'string' ? { rootExecutionId: raw.rootExecutionId } : {}),
      // Effective tenant (durable agent's, else the principal-bound header) —
      // Core stamps it on the approval at creation (tenant RLS).
      ...(commandTenantId ? { tenantId: commandTenantId } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };

    let result: OrchestrationResult;
    try {
      result = await cp.orchestrator.submit(input);
    } catch (err) {
      // Another Runtime process took this request between the lookup and here.
      if (err instanceof RequestIdInUseError) return await respondIdempotentReplay(err.existing);
      throw err;
    }
    const agent = actor.actorType === 'agent' ? (actor as AgentActor) : undefined;
    const revenueAttributed =
      typeof raw.revenueAttributed === 'number' && Number.isFinite(raw.revenueAttributed)
        ? raw.revenueAttributed
        : undefined;
    const outcomeSummary =
      typeof raw.outcomeSummary === 'string' && raw.outcomeSummary.length > 0
        ? raw.outcomeSummary
        : undefined;

    // On terminal completion/failure, seed a durable Outcome and expose it on
    // the Execution Object so clients get a stable outcomeId (not only a stub
    // OutcomeReference without identity).
    let seededOutcome:
      | { outcomeId: string; outcomeReference: ReturnType<typeof toOutcomeReference> }
      | undefined;
    if (result.status === 'completed' || result.status === 'failed') {
      seededOutcome = await seedDurableOutcome(cp, {
        runId: result.run.runId,
        missionId: result.run.missionId,
        status: result.status,
        ...(outcomeSummary !== undefined ? { outcomeSummary } : {}),
      });
    }

    const execution = createExecutionObject({
      run: result.run,
      agent,
      result: result.result,
      executionId: mintedExecutionId,
      parentExecutionId:
        (typeof raw.parentExecutionId === 'string'
          ? (raw.parentExecutionId as never)
          : undefined) ?? result.command.parentExecutionId,
      rootExecutionId:
        (typeof raw.rootExecutionId === 'string' ? (raw.rootExecutionId as never) : undefined) ??
        result.command.rootExecutionId,
      tenantId: agent?.tenantId ?? submitterTenantId,
      companyId: agent?.companyId,
      ventureId: agent?.ventureId,
      projectId: agent?.projectId,
      ...(revenueAttributed !== undefined ? { revenueAttributed } : {}),
      ...(outcomeSummary !== undefined ? { outcomeSummary } : {}),
      ...(seededOutcome ? { outcomeId: seededOutcome.outcomeId as never } : {}),
      // Which catalog service ran — the basis for earned autonomy (Mission 008).
      ...(catalogServiceKey ? { metadata: { serviceKey: catalogServiceKey } } : {}),
      ...(result.status === 'failed'
        ? {
            auditTrace: [
              {
                at: result.run.createdAt,
                event: 'execution.created',
                detail: { runId: result.run.runId, state: result.run.state },
              },
              ...failureAuditEntry(result.status, result.result, result.run.updatedAt),
            ],
          }
        : {}),
    });
    const persisted = await persistExecutionWithTrustScore(
      (e) => cp.dataLayer.executions.save(e),
      (id) => cp.dataLayer.evaluations?.getByExecutionId?.(id as never),
      {
        execution,
        agent,
        authorizeDecision:
          result.status === 'denied'
            ? 'DENY'
            : result.status === 'awaiting_approval'
              ? 'REQUIRE_APPROVAL'
              : 'ALLOW',
        gateRequired: result.status === 'awaiting_approval',
        ...(seededOutcome
          ? {
              outcomeStatus:
                result.status === 'failed' ? ('failed' as const) : ('pending' as const),
            }
          : {}),
      },
    );

    logger.info('gateway_command_submitted', {
      operation: 'POST /v1/commands',
      run_id: result.run.runId,
      execution_id: persisted.executionId,
      status: result.status,
      ...(seededOutcome ? { outcome_id: seededOutcome.outcomeId } : {}),
      ...(catalogServiceKey ? { service_key: catalogServiceKey } : {}),
    });

    const outcomeReference =
      seededOutcome?.outcomeReference ?? result.outcomeReference;

    const approval = result.approval
      ? await bindApprovalToExecution(cp, result.approval, {
          executionId: persisted.executionId,
          tenantId: persisted.tenantId,
          missionId: result.run.missionId,
        })
      : undefined;

    return {
      status: result.status === 'denied' ? 403 : result.status === 'awaiting_approval' ? 202 : 200,
      body: {
        status: result.status,
        run: result.run,
        execution: persisted,
        decision: result.decision,
        ...(result.result ? { result: result.result } : {}),
        ...(approval ? { approval } : {}),
        ...(outcomeReference ? { outcomeReference } : {}),
        ...(catalogService
          ? {
              service: {
                serviceKey: catalogService.serviceKey,
                version: catalogService.version,
                riskLevel: catalogService.riskLevel,
                approvalRequired: catalogService.approvalRequired,
                requiredPermissions: catalogService.requiredPermissions,
                capability: catalogService.capability,
                owner: catalogService.owner,
                costHintUnits: catalogService.costHintUnits,
                evalRefs: catalogService.evalRefs,
              },
            }
          : {}),
      },
    };
  } finally {
    releaseInflight?.();
  }
}

function missionStepInUseResponse(): GatewayResponse {
  return jsonError(
    409,
    'request_id_in_use',
    'a mission already ran this step under the same requestIdPrefix; to run it again on purpose, send a new prefix',
  );
}

function lineageDeniedResponse(): GatewayResponse {
  return jsonError(404, 'execution_not_found', 'parentExecutionId or rootExecutionId was not found');
}

function missionDeniedResponse(missionId: string): GatewayResponse {
  return jsonError(403, 'tenant_isolation_denied', `mission ${missionId} belongs to another tenant`);
}

async function getRun(
  runId: string,
  cp: ControlPlane,
  principal: Principal | null,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  // Read as the tenant the same caller submits as, so its own run stays visible.
  const tenantId = submitterTenant(principal, callerTenantId(req));
  bindRequestTenant(tenantId);
  const run = await cp.orchestrator.getRun(runId as never);
  if (!run || !(await ownsRun(cp, tenantId, run.runId)))
    return jsonError(404, 'run_not_found', `run ${runId} not found`);
  const execution = await cp.dataLayer.executions.getByRunId(run.runId);
  return { status: 200, body: { run, execution: execution ?? null } };
}

async function decideApproval(
  approvalId: string,
  body: unknown,
  cp: ControlPlane,
  logger: Logger,
  principal: Principal | null,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'decision body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  const required = cp.auth.mode === 'required';

  let claimedApprover: Actor | undefined;
  if (raw.actor !== undefined) {
    const actorParsed = Actor.safeParse(raw.actor);
    if (!actorParsed.success) {
      return jsonError(400, 'invalid_actor', 'actor must satisfy the Core Actor contract');
    }
    claimedApprover = actorParsed.data;
  }
  if (!required && claimedApprover && claimedApprover.actorId !== raw.decidedBy) {
    return jsonError(400, 'actor_mismatch', 'actor.actorId must match decidedBy');
  }
  if (typeof raw.approve !== 'boolean' || (!required && typeof raw.decidedBy !== 'string')) {
    return jsonError(
      400,
      'invalid_decision',
      required
        ? 'decision must include approve (boolean); the approver identity is taken from the authenticated principal'
        : 'decision must include approve (boolean) and decidedBy (actor id)',
    );
  }

  // Identity plane: in required mode the approver is DERIVED from the authenticated principal (never the body).
  const identity = await resolveDecisionIdentity(
    cp,
    {
      approvalId,
      bodyDecidedBy: raw.decidedBy,
      bodyActor: claimedApprover,
      tenantHeader: callerTenantId(req),
    },
    principal,
    cp.auth.mode,
    async () => {
      const r = await resolveApproverActor(cp, String(raw.decidedBy), claimedApprover, principal, cp.auth.mode);
      return r.ok
        ? { ok: true, decidedBy: String(raw.decidedBy), actor: r.actor, principal, identitySource: 'claimed' as const }
        : r;
    },
  );
  if (!identity.ok) {
    logger.warn('gateway_approval_decision_denied', {
      operation: 'POST /v1/approvals/:id/decision',
      approval_id: approvalId,
      code: identity.code,
      principal_id: principal?.principalId ?? null,
    });
    return authDeniedResponse(identity);
  }
  const parsed = ApprovalDecision.safeParse({
    approvalId,
    approve: raw.approve,
    decidedBy: identity.decidedBy,
    ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
  });
  if (!parsed.success) {
    return jsonError(400, 'invalid_decision', 'decision failed validation');
  }

  const pendingApproval = await cp.dataLayer.approvals.get(approvalId as never);
  if (parsed.data.approve && pendingApproval && !(await ownsParkedExecution(cp, pendingApproval))) {
    return jsonError(409, 'execution_id_in_use', 'this work has no execution record of its own; submit it again with a new requestId');
  }
  const result = await cp.orchestrator.resume(parsed.data);
  const actor = await cp.dataLayer.actors.get(result.run.actorId);
  const agent = actor?.actorType === 'agent' ? actor : undefined;
  const existing = await cp.dataLayer.executions.getByRunId(result.run.runId);

  let seededOutcome:
    | { outcomeId: string; outcomeReference: ReturnType<typeof toOutcomeReference> }
    | undefined;
  if (
    (result.status === 'completed' || result.status === 'failed') &&
    !existing?.outcomeId
  ) {
    seededOutcome = await seedDurableOutcome(cp, {
      runId: result.run.runId,
      missionId: result.run.missionId,
      status: result.status,
      ...(existing?.outcomeSummary ? { outcomeSummary: existing.outcomeSummary } : {}),
    });
  }

  const execution = createExecutionObject({
    run: result.run,
    agent,
    result: result.result,
    executionId: result.command.executionId ?? existing?.executionId,
    parentExecutionId: result.command.parentExecutionId ?? existing?.parentExecutionId,
    rootExecutionId: result.command.rootExecutionId ?? existing?.rootExecutionId,
    // The run keeps the tenant it was requested in, also if its agent moved since.
    tenantId: existing?.tenantId ?? agent?.tenantId,
    outcomeId:
      (seededOutcome?.outcomeId as never) ?? existing?.outcomeId,
    outcomeSummary: existing?.outcomeSummary,
    revenueAttributed: existing?.revenueAttributed,
    ...(typeof existing?.metadata?.['serviceKey'] === 'string'
      ? { metadata: { serviceKey: existing.metadata['serviceKey'] } }
      : {}),
    auditTrace: [
      ...(existing?.auditTrace ?? []),
      {
        at: result.run.updatedAt,
        event: parsed.data.approve ? 'approval.granted' : 'approval.rejected',
        detail: {
          approvalId,
          decidedBy: identity.decidedBy,
          identitySource: identity.identitySource,
          ...(identity.principal
            ? { principalId: identity.principal.principalId, principalKind: identity.principal.kind }
            : {}),
        },
      },
      ...(result.refusal
        ? [{ at: result.run.updatedAt, event: 'execution.refused', detail: { ...result.refusal } }]
        : []),
      ...failureAuditEntry(result.status, result.result, result.run.updatedAt),
      ...(seededOutcome
        ? [
            {
              at: result.run.updatedAt,
              event: 'outcome.seeded',
              detail: { outcomeId: seededOutcome.outcomeId },
            },
          ]
        : []),
    ],
  });
  const persisted = await persistExecutionWithTrustScore(
    (e) => cp.dataLayer.executions.save(e),
    (id) => cp.dataLayer.evaluations?.getByExecutionId?.(id as never),
    {
      execution,
      agent,
      authorizeDecision: result.status === 'denied' ? 'DENY' : 'ALLOW',
      gateRequired: true,
      approvalGranted: parsed.data.approve === true && !result.refusal,
      approvalByHuman: true,
      computedAt: result.run.updatedAt,
    },
  );

  // Backfill the approval → execution link for gates requested before binding existed.
  const decided = await cp.dataLayer.approvals.get(approvalId as never);
  if (decided) {
    await bindApprovalToExecution(cp, decided, {
      executionId: persisted.executionId,
      tenantId: persisted.tenantId,
      missionId: result.run.missionId,
    });
  }

  logger.info('gateway_approval_decided', {
    operation: 'POST /v1/approvals/:id/decision',
    approval_id: approvalId,
    run_id: result.run.runId,
    execution_id: persisted.executionId,
    status: result.status,
    decided_by: identity.decidedBy,
    identity_source: identity.identitySource,
    principal_id: identity.principal?.principalId ?? null,
    ...(result.refusal ? { refusal: result.refusal.code } : {}),
    ...(persisted.outcomeId ? { outcome_id: persisted.outcomeId } : {}),
  });

  // A mission gate resumes the original run above. Continue its remaining
  // steps from the durable command snapshot so a human decision advances the
  // workflow without a second browser-supplied actor or payload.
  let continuation: Record<string, unknown> | undefined;
  if (parsed.data.approve && result.status === 'completed' && pendingApproval) {
    const context = pendingApproval.command.metadata?.['operatorLoopContinuation'];
    const step = pendingApproval.command.metadata?.['missionOrchestration'];
    if (
      context && typeof context === 'object' && !Array.isArray(context) &&
      step && typeof step === 'object' && !Array.isArray(step) &&
      pendingApproval.command.missionId && pendingApproval.command.workflowId &&
      typeof (step as Record<string, unknown>)['stepIndex'] === 'number'
    ) {
      const saved = context as Record<string, unknown>;
      const nextStep = Number((step as Record<string, unknown>)['stepIndex']) + 1;
      const workflow = await cp.dataLayer.workflows.get(pendingApproval.command.workflowId);
      if (workflow && nextStep < workflow.steps.length) {
        const payloads = saved['stepPayloads'];
        const stepPayloads = payloads && typeof payloads === 'object' && !Array.isArray(payloads)
          ? payloads as Record<string, Record<string, unknown>> : {};
        try {
          const continuingActor = await cp.dataLayer.actors.get(pendingApproval.command.actor.actorId);
          if (!continuingActor ||
              (continuingActor.actorType === 'agent' && continuingActor.tenantId !== persisted.tenantId)) {
            throw new Error('mission actor is unavailable or outside the original tenant');
          }
          const continued = await cp.missionOrchestrator.run({
            missionId: pendingApproval.command.missionId,
            workflowId: pendingApproval.command.workflowId,
            actor: continuingActor,
            resumeFromStep: nextStep,
            rootExecutionId: persisted.rootExecutionId ?? persisted.executionId,
            parentExecutionId: persisted.executionId,
            stepPayloads,
            ...(typeof saved['requestIdPrefix'] === 'string'
              ? { requestIdPrefix: saved['requestIdPrefix'] } : {}),
            ...(persisted.tenantId ? { tenantId: persisted.tenantId } : {}),
            metadata: {
              ...withoutRuntimeOnlyMetadata(pendingApproval.command.metadata),
              ...(persisted.tenantId ? { tenantId: persisted.tenantId } : {}),
            },
          });
          const steps = await persistMissionSteps(cp, continued, continuingActor, persisted.tenantId);
          continuation = {
            status: continued.status,
            ...missionRefusal(continued),
            stoppedAtStep: continued.stoppedAtStep ?? null,
            rootExecutionId: continued.rootExecutionId,
            steps,
          };
        } catch (err) {
          logger.error('gateway_mission_continuation_failed', {
            approval_id: approvalId,
            mission_id: pendingApproval.command.missionId,
            error: err instanceof Error ? err.message : String(err),
          });
          continuation = { status: 'failed', error: 'continuation_failed' };
        }
      } else if (workflow) {
        continuation = { status: 'completed', steps: [] };
      }
    }
  }

  return {
    status: result.status === 'denied' ? 403 : 200,
    body: {
      status: result.status,
      ...(result.refusal ? { error: result.refusal.code, message: result.refusal.reason } : {}),
      run: result.run,
      execution: persisted,
      decision: result.decision,
      ...(result.result ? { result: result.result } : {}),
      ...(continuation ? { continuation } : {}),
      ...(seededOutcome
        ? { outcomeReference: seededOutcome.outcomeReference }
        : result.outcomeReference
          ? { outcomeReference: result.outcomeReference }
          : {}),
    },
  };
}

/**
 * Proof-only: simulate a human booking into the selected fake CRM backend so
 * AT-5 can verify via crm.appointment.read without enabling
 * crm.appointment.create. Refused unless AION_PROOF=1 and GHL_BACKEND=fake;
 * with CRM_PROVIDER=twenty it also requires TWENTY_BACKEND=fake and seeds the
 * shared fake Twenty workspace.
 */
async function seedFakeGhlAppointment(
  body: unknown,
  logger: Logger,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const twenty = process.env.CRM_PROVIDER?.trim().toLowerCase() === 'twenty';
  if (
    process.env.AION_PROOF !== '1' ||
    process.env.GHL_BACKEND !== 'fake' ||
    (twenty && process.env.TWENTY_BACKEND?.trim().toLowerCase() !== 'fake')
  ) {
    return jsonError(
      403,
      'proof_only',
      'POST /v1/proof/fake-ghl/seed-appointment requires AION_PROOF=1 and GHL_BACKEND=fake ' +
        '(and TWENTY_BACKEND=fake when CRM_PROVIDER=twenty)',
    );
  }
  const fakeBackend = twenty ? sharedFakeTwentyBackend : sharedFakeGhlBackend;
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const tenantId =
    (typeof input['tenantId'] === 'string' && input['tenantId']) ||
    callerTenantId(req);
  const contactId = typeof input['contactId'] === 'string' ? input['contactId'] : '';
  if (!tenantId || !contactId) {
    return jsonError(400, 'invalid_input', 'tenantId and contactId are required');
  }
  const appointment = fakeBackend.seedAppointment(tenantId, {
    contactId,
    title: typeof input['title'] === 'string' ? input['title'] : undefined,
    startAt: typeof input['startAt'] === 'string' ? input['startAt'] : undefined,
    endAt: typeof input['endAt'] === 'string' ? input['endAt'] : undefined,
    calendarId: typeof input['calendarId'] === 'string' ? input['calendarId'] : undefined,
    id: typeof input['id'] === 'string' ? input['id'] : undefined,
  });
  logger.info('proof_fake_ghl_seed_appointment', {
    operation: 'POST /v1/proof/fake-ghl/seed-appointment',
    tenant_id: tenantId,
    contact_id: contactId,
    appointment_id: appointment.id,
  });
  return { status: 200, body: { appointment, humanOperated: true } };
}

function callerTenantId(req: IncomingMessage): string | undefined {
  const header = req.headers['x-aion-tenant-id'];
  if (typeof header === 'string' && header.length > 0) return header;
  if (Array.isArray(header) && header[0]) return header[0];
  return undefined;
}

/**
 * Mission 003: cross-tenant execution reads are DENY at the platform boundary.
 * Callers must present `x-aion-tenant-id` matching the execution's tenant.
 */
function assertExecutionTenantAccess(
  execution: { tenantId?: string },
  req: IncomingMessage,
): GatewayResponse | null {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read executions (Mission 003)',
    );
  }
  // When a Principal is authenticated, the tenant header is a filter — not
  // authority. It must be within the principal's bound tenantIds.
  const principal = principalContext.getStore() ?? null;
  const tenantDenied = assertPrincipalTenantAccess(principal, callerTenant, { requireTenant: true });
  if (tenantDenied) return authDeniedResponse(tenantDenied);
  if (execution.tenantId && execution.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot read execution owned by ${execution.tenantId}`,
    );
  }
  return null;
}

async function getExecution(
  executionId: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const execution = await cp.dataLayer.executions.get(executionId as never);
  if (!execution) {
    return jsonError(404, 'execution_not_found', `execution ${executionId} not found`);
  }
  const denied = assertExecutionTenantAccess(execution, req);
  if (denied) return denied;
  return { status: 200, body: { execution } };
}

async function getExecutionByRun(
  runId: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const execution = await cp.dataLayer.executions.getByRunId(runId as never);
  if (!execution) {
    return jsonError(404, 'execution_not_found', `no execution for run ${runId}`);
  }
  const denied = assertExecutionTenantAccess(execution, req);
  if (denied) return denied;
  return { status: 200, body: { execution } };
}

/**
 * Mission 004 — list Execution Objects under a shared root lineage tree.
 * Tenant header required (same isolation boundary as other execution GETs).
 */
async function getExecutionsByRoot(
  rootExecutionId: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const executions = await cp.dataLayer.executions.listByRoot(rootExecutionId as never);
  if (executions.length === 0) {
    return jsonError(
      404,
      'execution_not_found',
      `no executions under root ${rootExecutionId}`,
    );
  }
  // Deny if ANY tree member is cross-tenant for the caller.
  for (const execution of executions) {
    const denied = assertExecutionTenantAccess(execution, req);
    if (denied) return denied;
  }
  return {
    status: 200,
    body: { rootExecutionId, executions, count: executions.length },
  };
}

/**
 * Mission 006 — list missions referenced by tenant executions.
 */
async function listMissions(
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to list missions (Mission 006)',
    );
  }
  const missions = await cp.dataLayer.missions.listForTenant(callerTenant);
  return { status: 200, body: { missions } };
}

async function listTenantAgents(
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const tenantId = callerTenantId(req);
  const denied = assertPrincipalTenantAccess(principalContext.getStore() ?? null, tenantId, {
    requireTenant: true,
  });
  if (denied) return authDeniedResponse(denied);
  const actors = await cp.dataLayer.actors.list();
  const agents = actors.filter((actor): actor is AgentActor =>
    actor.actorType === 'agent' && actor.tenantId === tenantId);
  return { status: 200, body: { agents, count: agents.length } };
}

/**
 * Mission 006 — fetch one mission when the tenant has any execution referencing it.
 */
async function getMission(
  missionIdRaw: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read missions (Mission 006)',
    );
  }
  const parsed = MissionId.safeParse(missionIdRaw);
  if (!parsed.success) {
    return jsonError(400, 'invalid_mission_id', 'missionId must be a Core MissionId');
  }
  const mission = await cp.dataLayer.missions.get(parsed.data);
  if (!mission) {
    return jsonError(404, 'mission_not_found', `mission ${missionIdRaw} not found`);
  }
  const tenantMissions = await cp.dataLayer.missions.listForTenant(callerTenant);
  if (!tenantMissions.some((m) => m.missionId === mission.missionId)) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot read mission ${missionIdRaw}`,
    );
  }
  return { status: 200, body: { mission } };
}

/**
 * OL-001 — update mission status and/or merge metadata (terminal outcomes).
 *
 * Used to close production missions with an explicit, visible outcome — including
 * `completed_with_exception` recorded under `metadata.terminalOutcome` while
 * Core `Mission.status` stays within the existing enum (`completed`).
 * Waivers must not be silent: callers put step-level PASS/WAIVED evidence in
 * `metadata.terminalOutcome`.
 */
async function patchMission(
  missionIdRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to patch missions',
    );
  }
  const parsedId = MissionId.safeParse(missionIdRaw);
  if (!parsedId.success) {
    return jsonError(400, 'invalid_mission_id', 'missionId must be a Core MissionId');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'PATCH body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  if (raw.status === undefined && raw.metadata === undefined) {
    return jsonError(
      400,
      'invalid_body',
      'PATCH requires status and/or metadata',
    );
  }

  const existing = await cp.dataLayer.missions.get(parsedId.data);
  if (!existing) {
    return jsonError(404, 'mission_not_found', `mission ${missionIdRaw} not found`);
  }
  const tenantMissions = await cp.dataLayer.missions.listForTenant(callerTenant);
  if (!tenantMissions.some((m) => m.missionId === existing.missionId)) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot patch mission ${missionIdRaw}`,
    );
  }

  let nextStatus = existing.status;
  if (raw.status !== undefined) {
    const statusParsed = MissionStatus.safeParse(raw.status);
    if (!statusParsed.success) {
      return jsonError(
        400,
        'invalid_status',
        'status must be a Core MissionStatus (draft|active|paused|completed|cancelled)',
      );
    }
    nextStatus = statusParsed.data;
  }

  let nextMetadata: Record<string, unknown> = { ...existing.metadata };
  if (raw.metadata !== undefined) {
    if (!raw.metadata || typeof raw.metadata !== 'object' || Array.isArray(raw.metadata)) {
      return jsonError(400, 'invalid_metadata', 'metadata must be a JSON object');
    }
    nextMetadata = {
      ...nextMetadata,
      ...(raw.metadata as Record<string, unknown>),
    };
  }

  // Honest OL close: if terminalOutcome declares completed_with_exception,
  // force Core status to completed so the mission leaves "active" without a
  // silent drop. Display layers read terminalOutcome.status for the badge.
  const terminal = nextMetadata.terminalOutcome;
  if (
    terminal &&
    typeof terminal === 'object' &&
    !Array.isArray(terminal) &&
    (terminal as Record<string, unknown>).status === 'completed_with_exception'
  ) {
    nextStatus = 'completed';
    nextMetadata = {
      ...nextMetadata,
      outcomeStatus: 'completed_with_exception',
    };
  }

  const updated = Mission.parse({
    ...existing,
    status: nextStatus,
    metadata: nextMetadata,
  });
  await cp.dataLayer.missions.save(updated);
  return { status: 200, body: { mission: updated } };
}

/**
 * Mission 006 — recent executions for the caller tenant.
 */
async function listRecentExecutions(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to list executions (Mission 006)',
    );
  }
  const params = new URL(url, 'http://localhost').searchParams;
  const limitRaw = params.get('limit');
  const limit = limitRaw ? Number(limitRaw) : 50;
  if (!Number.isFinite(limit) || limit < 1) {
    return jsonError(400, 'invalid_limit', 'limit must be a positive number');
  }
  const executions = await cp.dataLayer.executions.listRecentForTenant(
    callerTenant,
    Math.trunc(limit),
  );
  return { status: 200, body: { executions, count: executions.length } };
}

/**
 * Mission 006 — bounded approval inspect queue for the caller tenant.
 */
async function listApprovals(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to list approvals (Mission 006)',
    );
  }
  const params = new URL(url, 'http://localhost').searchParams;
  const statusRaw = params.get('status');
  let status: ApprovalStatus | undefined;
  if (statusRaw) {
    const parsed = ApprovalStatus.safeParse(statusRaw);
    if (!parsed.success) {
      return jsonError(
        400,
        'invalid_status',
        'status must be pending, granted, or rejected',
      );
    }
    status = parsed.data;
  }
  const approvals = await cp.dataLayer.approvals.listForTenant(callerTenant, status);
  return { status: 200, body: { approvals, count: approvals.length } };
}

/**
 * Mission 005 — mission economics rollup (SQL-derived; tenant header required).
 */
async function getMissionEconomics(
  missionIdRaw: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read mission economics (Mission 005)',
    );
  }
  const parsed = MissionId.safeParse(missionIdRaw);
  if (!parsed.success) {
    return jsonError(400, 'invalid_mission_id', 'missionId must be a Core MissionId');
  }
  const mission = await cp.dataLayer.missions.get(parsed.data);
  if (!mission) {
    return jsonError(404, 'mission_not_found', `mission ${missionIdRaw} not found`);
  }
  const economics = await cp.dataLayer.economics.rollupByMission(
    parsed.data,
    callerTenant,
  );
  return { status: 200, body: { economics } };
}

/**
 * Mission 005 — scope / holding economics rollup.
 * Query: tenantId (optional; defaults to header), companyId, ventureId, projectId.
 * Tenant header required; query tenantId must match header when both present.
 */
async function getScopeEconomics(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read scope economics (Mission 005)',
    );
  }
  const params = new URL(url, 'http://localhost').searchParams;
  const queryTenant = params.get('tenantId');
  if (queryTenant && queryTenant !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot roll up tenant ${queryTenant}`,
    );
  }
  const scopeRaw = {
    tenantId: queryTenant ?? callerTenant,
    ...(params.get('companyId') ? { companyId: params.get('companyId')! } : {}),
    ...(params.get('ventureId') ? { ventureId: params.get('ventureId')! } : {}),
    ...(params.get('projectId') ? { projectId: params.get('projectId')! } : {}),
  };
  const scopeParsed = EconomicsScopeDims.safeParse(scopeRaw);
  if (!scopeParsed.success) {
    return jsonError(
      400,
      'invalid_scope',
      'economics scope requires tenantId (and optional company/venture/project)',
    );
  }
  const economics = await cp.dataLayer.economics.rollupByScope(scopeParsed.data);
  return { status: 200, body: { economics } };
}

function routingOverrideKey(
  tenantId: string,
  capability?: string,
  serviceKey?: string,
): string {
  return `${tenantId}|${capability ?? serviceKey ?? '*'}`;
}

/**
 * Mission 007 — record a durable EvaluationResult (tenant header required).
 * Body may be a full EvaluationResult or CreateEvaluationInput fields.
 */
async function createEvaluation(
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to write evaluations (Mission 007)',
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'evaluation body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  if (raw.tenantId && raw.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot write evaluations for tenant ${String(raw.tenantId)}`,
    );
  }
  let evaluation;
  try {
    if (raw.evaluationId) {
      evaluation = EvaluationResult.parse({ ...raw, tenantId: callerTenant });
    } else {
      evaluation = createEvaluationResult({
        ...(raw as unknown as Parameters<typeof createEvaluationResult>[0]),
        tenantId: callerTenant,
      });
    }
  } catch (err) {
    return jsonError(
      400,
      'invalid_evaluation',
      err instanceof Error ? err.message : 'evaluation failed validation',
    );
  }
  if (separatesTenants(cp)) {
    const target = await cp.dataLayer.executions.get(evaluation.executionId);
    if (target?.tenantId !== callerTenant) {
      return jsonError(404, 'execution_not_found', `execution ${evaluation.executionId} not found`);
    }
  }
  await cp.dataLayer.evaluations.save(evaluation);

  // Recompute Trust Score when evaluation arrives after a terminal execution.
  const linked = await cp.dataLayer.executions.get(evaluation.executionId);
  if (linked && isTerminalExecutionStatus(linked.status)) {
    const actor = linked.actorId
      ? await cp.dataLayer.actors.get(linked.actorId)
      : undefined;
    const agent = actor?.actorType === 'agent' ? actor : undefined;
    const scored = attachAgentTrustScore({
      execution: linked,
      agent,
      evaluation,
      authorizeDecision:
        linked.status === 'denied'
          ? 'DENY'
          : linked.status === 'awaiting_approval'
            ? 'REQUIRE_APPROVAL'
            : 'ALLOW',
    });
    await cp.dataLayer.executions.save(scored);
    return {
      status: 201,
      body: {
        evaluation,
        execution: scored,
        agentTrustScore: scored.metadata['agentTrustScore'],
      },
    };
  }

  return { status: 201, body: { evaluation } };
}

async function getEvaluation(
  evaluationIdRaw: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read evaluations (Mission 007)',
    );
  }
  const parsed = EvaluationId.safeParse(evaluationIdRaw);
  if (!parsed.success) {
    return jsonError(400, 'invalid_evaluation_id', 'evaluationId must be a Core EvaluationId');
  }
  const evaluation = await cp.dataLayer.evaluations.get(parsed.data);
  if (!evaluation) {
    return jsonError(404, 'evaluation_not_found', `evaluation ${evaluationIdRaw} not found`);
  }
  if (evaluation.tenantId && evaluation.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot read evaluation owned by ${evaluation.tenantId}`,
    );
  }
  return { status: 200, body: { evaluation } };
}

async function getEvaluationByExecution(
  executionIdRaw: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read evaluations (Mission 007)',
    );
  }
  const parsed = ExecutionId.safeParse(executionIdRaw);
  if (!parsed.success) {
    return jsonError(400, 'invalid_execution_id', 'executionId must be a Core ExecutionId');
  }
  const evaluation = await cp.dataLayer.evaluations.getByExecutionId(parsed.data);
  if (!evaluation) {
    return jsonError(
      404,
      'evaluation_not_found',
      `no evaluation for execution ${executionIdRaw}`,
    );
  }
  if (evaluation.tenantId && evaluation.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot read evaluation owned by ${evaluation.tenantId}`,
    );
  }
  return { status: 200, body: { evaluation } };
}

async function getScorecards(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read scorecards (Mission 007)',
    );
  }
  const params = new URL(url, 'http://localhost').searchParams;
  const queryTenant = params.get('tenantId');
  if (queryTenant && queryTenant !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot read scorecards for tenant ${queryTenant}`,
    );
  }
  const capability = params.get('capability') ?? undefined;
  const serviceKey = params.get('serviceKey') ?? undefined;
  const scorecards = await cp.dataLayer.evaluations.scorecardsForTenant(callerTenant, {
    ...(capability ? { capability } : {}),
    ...(serviceKey ? { serviceKey } : {}),
  });
  return { status: 200, body: { scorecards, count: scorecards.length } };
}

/**
 * Mission 007 — recommendation-only routing. Deterministic fallback always
 * present; does not reorder ExecutionRegistry adapters.
 */
async function recommendRouting(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required for routing recommendations (Mission 007)',
    );
  }
  const params = new URL(url, 'http://localhost').searchParams;
  const queryTenant = params.get('tenantId');
  if (queryTenant && queryTenant !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot recommend routes for tenant ${queryTenant}`,
    );
  }
  const capability = params.get('capability') ?? undefined;
  const serviceKeyRaw = params.get('serviceKey') ?? undefined;
  let serviceKey: ReturnType<typeof ServiceKey.parse> | undefined;
  if (serviceKeyRaw) {
    const sk = ServiceKey.safeParse(serviceKeyRaw);
    if (!sk.success) {
      return jsonError(400, 'invalid_service_key', 'serviceKey must match name@version');
    }
    serviceKey = sk.data;
  }
  const scorecards = await cp.dataLayer.evaluations.scorecardsForTenant(callerTenant, {
    ...(capability ? { capability } : {}),
    ...(serviceKey ? { serviceKey } : {}),
  });
  const override =
    cp.routingOverrides.get(routingOverrideKey(callerTenant, capability, serviceKey)) ??
    cp.routingOverrides.get(routingOverrideKey(callerTenant, capability)) ??
    cp.routingOverrides.get(routingOverrideKey(callerTenant, undefined, serviceKey));
  const recommendation = recommendRoute({
    tenantId: callerTenant,
    ...(capability ? { capability } : {}),
    ...(serviceKey ? { serviceKey } : {}),
    scorecards,
    ...(override ? { override } : {}),
  });
  return { status: 200, body: { recommendation } };
}

async function setRoutingOverride(
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to set routing overrides (Mission 007)',
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'override body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  const capability =
    typeof raw.capability === 'string' ? raw.capability : undefined;
  const serviceKey =
    typeof raw.serviceKey === 'string' ? raw.serviceKey : undefined;
  const overrideParsed = RoutingOverride.safeParse(raw.override ?? raw);
  if (!overrideParsed.success) {
    return jsonError(
      400,
      'invalid_override',
      'override requires candidate, reason, setBy, setAt',
    );
  }
  const key = routingOverrideKey(callerTenant, capability, serviceKey);
  cp.routingOverrides.set(key, overrideParsed.data);
  return {
    status: 200,
    body: {
      override: overrideParsed.data,
      key,
      note: 'Recommendation-only — ExecutionRegistry deterministic route remains fallback',
    },
  };
}

function parseEnvironment(raw: unknown): AutonomyEnvironment {
  return raw === 'production' ? 'production' : 'staging';
}

/** Mission 008 — dry-run eligible autonomy level from evidence. */
async function evaluateAutonomyEligibility(
  body: unknown,
  _cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required for autonomy evaluate (Mission 008)',
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'evaluate body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  if (raw.tenantId && raw.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot evaluate autonomy for ${String(raw.tenantId)}`,
    );
  }
  let evidence;
  try {
    evidence = buildAutonomyEvidence(
      (raw.evidence ?? {
        sampleCount: raw.sampleCount,
        successCount: raw.successCount,
        policyViolationCount: raw.policyViolationCount ?? 0,
        humanInterventionCount: raw.humanInterventionCount ?? 0,
        sumEvalScore: raw.sumEvalScore,
        costs: raw.costs,
        rollbackCount: raw.rollbackCount,
      }) as Parameters<typeof buildAutonomyEvidence>[0],
    );
  } catch (err) {
    return jsonError(
      400,
      'invalid_evidence',
      err instanceof Error ? err.message : 'invalid evidence',
    );
  }
  const serviceRisk = (typeof raw.serviceRisk === 'string'
    ? raw.serviceRisk
    : 'R1') as RiskLevel;
  const environment = parseEnvironment(raw.environment);
  const l4Allowed = raw.l4Allowed === true;
  const eligibleLevel = computeEligibleAutonomyLevel({
    evidence,
    serviceRisk,
    environment,
    l4Allowed,
  });
  return {
    status: 200,
    body: { eligibleLevel, evidence, serviceRisk, environment, l4Allowed },
  };
}

async function promoteAutonomy(
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
  principal: Principal | null,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required for autonomy promote (Mission 008)',
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'promote body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  if (raw.tenantId && raw.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot promote autonomy for ${String(raw.tenantId)}`,
    );
  }
  if (typeof raw.agentId !== 'string') {
    return jsonError(400, 'invalid_agent_id', 'agentId is required');
  }
  let scope: GrantScope | undefined;
  if (cp.auth.mode === 'required') {
    const resolved = await resolveGrantScope(cp, principal, callerTenant, raw);
    if (!resolved.ok) return jsonError(resolved.status, resolved.code, resolved.message);
    scope = resolved.scope;
  }
  let evidence;
  try {
    evidence =
      scope?.evidence ??
      buildAutonomyEvidence((raw.evidence ?? raw) as Parameters<typeof buildAutonomyEvidence>[0]);
  } catch (err) {
    return jsonError(
      400,
      'invalid_evidence',
      err instanceof Error ? err.message : 'invalid evidence',
    );
  }
  const serviceRisk =
    scope?.serviceRisk ??
    ((typeof raw.serviceRisk === 'string' ? raw.serviceRisk : 'R1') as RiskLevel);
  const environment = scope?.environment ?? parseEnvironment(raw.environment);
  const l4Allowed = raw.l4Allowed === true;
  const eligibleLevel = computeEligibleAutonomyLevel({
    evidence,
    serviceRisk,
    environment,
    l4Allowed,
  });
  const levelOrder = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;
  const requested =
    typeof raw.currentLevel === 'string' ? raw.currentLevel : eligibleLevel;
  const reqIdx = levelOrder.indexOf(requested as (typeof levelOrder)[number]);
  const eligIdx = levelOrder.indexOf(eligibleLevel);
  const currentLevel =
    reqIdx >= 0 && reqIdx <= eligIdx
      ? (requested as (typeof levelOrder)[number])
      : eligibleLevel;

  if (eligibleLevel === 'L1' && raw.force !== true) {
    return jsonError(
      409,
      'insufficient_evidence',
      scope
        ? `recorded history does not qualify for promotion above L1 (${evidence.sampleCount} finished runs on record)`
        : 'evidence does not qualify for promotion above L1',
    );
  }

  try {
    const grant = createAutonomyGrant({
      agentId: raw.agentId as never,
      tenantId: callerTenant,
      environment,
      currentLevel,
      eligibleLevel,
      evidence,
      grantReason:
        typeof raw.grantReason === 'string'
          ? raw.grantReason
          : `promoted to ${currentLevel} by evidence`,
      ...(typeof raw.serviceKey === 'string'
        ? { serviceKey: raw.serviceKey as never }
        : {}),
      // Grants match on service OR capability; an earned one covers its service only.
      ...(typeof raw.capability === 'string' && !scope
        ? { capability: raw.capability as never }
        : {}),
      grantedBy: scope || raw.grantedBy === 'human' ? 'human' : 'policy',
      ...(scope ? { metadata: issuerMetadata(scope.issuerActorId) } : {}),
      l4Allowed,
      maxWaiveRisk: serviceRisk === 'R3' ? 'R2' : (serviceRisk as never),
    });
    const safeGrant = AutonomyGrant.parse({
      ...grant,
      maxWaiveRisk: grant.maxWaiveRisk === 'R3' ? 'R2' : grant.maxWaiveRisk,
    });
    await cp.dataLayer.autonomyGrants.save(safeGrant);
    return { status: 201, body: { grant: safeGrant } };
  } catch (err) {
    return jsonError(
      400,
      'invalid_grant',
      err instanceof Error ? err.message : 'grant failed',
    );
  }
}

async function demoteAutonomy(
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
  principal: Principal | null,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required for autonomy demote (Mission 008)',
    );
  }
  const tenantDenied = assertPrincipalTenantAccess(principal, callerTenant, { requireTenant: true });
  if (tenantDenied) return authDeniedResponse(tenantDenied);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'demote body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  if (raw.tenantId && raw.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot demote autonomy for ${String(raw.tenantId)}`,
    );
  }
  const environment = parseEnvironment(raw.environment);
  let grant =
    typeof raw.grantId === 'string'
      ? await cp.dataLayer.autonomyGrants.get(raw.grantId)
      : undefined;
  if (!grant && typeof raw.agentId === 'string') {
    grant = await cp.dataLayer.autonomyGrants.getActive({
      tenantId: callerTenant,
      agentId: raw.agentId,
      environment,
      ...(typeof raw.serviceKey === 'string'
        ? { serviceKey: raw.serviceKey }
        : {}),
      ...(typeof raw.capability === 'string'
        ? { capability: raw.capability }
        : {}),
    });
  }
  if (!grant || grant.tenantId !== callerTenant) {
    return jsonError(404, 'grant_not_found', 'active autonomy grant not found');
  }
  const reason =
    raw.reason === 'policy_violation' ||
    raw.reason === 'evidence_degraded' ||
    raw.reason === 'high_risk'
      ? raw.reason
      : 'manual';
  const nextLevel = demoteAutonomyLevel(grant.currentLevel, reason);
  const demoted = AutonomyGrant.parse({
    ...grant,
    currentLevel: nextLevel,
    eligibleLevel: nextLevel,
    status: 'revoked',
    lastReviewedAt: new Date().toISOString(),
    revokedAt: new Date().toISOString(),
    revokeReason:
      typeof raw.revokeReason === 'string'
        ? raw.revokeReason
        : `demoted to ${nextLevel} (${reason})`,
  });
  await cp.dataLayer.autonomyGrants.save(demoted);
  return { status: 200, body: { grant: demoted } };
}

async function listAutonomyGrants(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to list autonomy grants (Mission 008)',
    );
  }
  const params = new URL(url, 'http://localhost').searchParams;
  const queryTenant = params.get('tenantId');
  if (queryTenant && queryTenant !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot list grants for ${queryTenant}`,
    );
  }
  const grants = await cp.dataLayer.autonomyGrants.listForTenant(callerTenant, {
    ...(params.get('agentId') ? { agentId: params.get('agentId')! } : {}),
    ...(params.get('status') ? { status: params.get('status')! } : {}),
  });
  return { status: 200, body: { grants, count: grants.length } };
}

async function getAutonomyGrant(
  grantIdRaw: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read autonomy grants (Mission 008)',
    );
  }
  const parsed = AutonomyGrantId.safeParse(grantIdRaw);
  if (!parsed.success) {
    return jsonError(400, 'invalid_grant_id', 'grantId must be an AutonomyGrantId');
  }
  const grant = await cp.dataLayer.autonomyGrants.get(parsed.data);
  if (!grant) {
    return jsonError(404, 'grant_not_found', `grant ${grantIdRaw} not found`);
  }
  if (grant.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot read grant owned by ${grant.tenantId}`,
    );
  }
  return { status: 200, body: { grant } };
}

async function listSideEffects(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to list side-effects (Mission 009)',
    );
  }
  const params = new URL(url, 'http://localhost').searchParams;
  const queryTenant = params.get('tenantId');
  if (queryTenant && queryTenant !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot list side-effects for ${queryTenant}`,
    );
  }
  const effects = await cp.dataLayer.externalSideEffects.listForTenant(callerTenant, {
    ...(params.get('executionId') ? { executionId: params.get('executionId')! } : {}),
  });
  return { status: 200, body: { sideEffects: effects, count: effects.length } };
}

async function getSideEffect(
  sideEffectIdRaw: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read side-effects (Mission 009)',
    );
  }
  const effect = await cp.dataLayer.externalSideEffects.get(sideEffectIdRaw);
  if (!effect) {
    return jsonError(404, 'side_effect_not_found', `side-effect ${sideEffectIdRaw} not found`);
  }
  if (effect.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot read side-effect owned by ${effect.tenantId}`,
    );
  }
  return { status: 200, body: { sideEffect: effect } };
}

/**
 * Mission 004 — run (or resume) a multi-step Mission via MissionOrchestrator.
 *
 * Accepts either already-saved missionId/workflowId, or inline mission/workflow
 * objects that are persisted first. Persists one Execution Object per step with
 * correct parent/root lineage.
 */
async function runMission(
  body: unknown,
  cp: ControlPlane,
  logger: Logger,
  principal: Principal | null,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'mission run body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;

  const actorParsed = Actor.safeParse(raw.actor);
  if (!actorParsed.success) {
    return jsonError(400, 'invalid_actor', 'actor must satisfy the Core Actor contract');
  }

  // Durable Actor grants win over the body. Operator mission delegation is
  // limited to an existing agent in one of the principal's tenants.
  const claimedActor = actorParsed.data;
  // An authenticated operator may launch a mission with an already registered
  // agent in the same tenant. The persisted agent grants remain authoritative;
  // a browser-supplied actor cannot mint or enlarge them.
  const delegated = cp.auth.mode === 'required' && principal?.kind === 'operator' &&
    claimedActor.actorType === 'agent' && claimedActor.actorId !== principal.actorId;
  let resolved;
  if (delegated) {
    if (!principal.roles.includes('invoke')) {
      return jsonError(403, 'actor_forbidden', 'operator lacks invoke role');
    }
    const existing = await cp.dataLayer.actors.get(claimedActor.actorId);
    if (!existing || existing.actorType !== 'agent') {
      return jsonError(403, 'actor_not_registered', 'mission agent must already be registered');
    }
    if (!existing.tenantId || !principal.tenantIds.includes(existing.tenantId) ||
        callerTenantId(req) !== existing.tenantId) {
      return jsonError(403, 'tenant_forbidden', 'mission agent is outside the operator tenant');
    }
    if (!registryAllowsExecution(existing)) {
      return jsonError(403, 'agent_revoked', `mission agent is ${existing.revocationState}`);
    }
    resolved = { ok: true as const, actor: existing, registered: false };
  } else {
    resolved = await resolveDurableActor(cp, claimedActor, principal, cp.auth.mode);
  }
  if (!resolved.ok) return authDeniedResponse(resolved);
  const actor = resolved.actor;
  // Durable agent tenant scopes the mission's step rows (tenant RLS).
  if (actor.actorType === 'agent' && (actor as AgentActor).tenantId) {
    bindRequestTenant((actor as AgentActor).tenantId);
  }

  // Operator Loop: human/system actors take the caller's tenant (bound to the
  // Principal) so step executions and their approvals are tenant-scoped.
  let submitterTenantId: string | undefined;
  if (actor.actorType !== 'agent') {
    submitterTenantId = submitterTenant(principal, callerTenantId(req));
    const tenantDenied = assertPrincipalTenantAccess(principal, submitterTenantId, {
      requireTenant: separatesTenants(cp),
    });
    if (tenantDenied) return authDeniedResponse(tenantDenied);
    bindRequestTenant(submitterTenantId);
  }

  const workTenantId =
    actor.actorType === 'agent' ? (actor as AgentActor).tenantId : submitterTenantId;

  // Lineage is for resuming. A new run's first step IS the root, so a root named
  // by the caller would choose that step's execution id.
  const resuming = typeof raw.resumeFromStep === 'number' && raw.resumeFromStep > 0;
  if (resuming && !(await mayAttachTo(cp, workTenantId, raw.parentExecutionId, raw.rootExecutionId))) {
    return lineageDeniedResponse();
  }
  // Before anything is stored: the same launch sent twice must not run twice.
  if (typeof raw.requestIdPrefix === 'string') {
    const firstStep = resuming ? raw.resumeFromStep : 0;
    if (await cp.dataLayer.runs.getByRequestId(`req_${raw.requestIdPrefix}:step:${firstStep}`)) {
      return missionStepInUseResponse();
    }
  }

  let missionId: string | undefined =
    typeof raw.missionId === 'string' ? raw.missionId : undefined;
  let workflowId: string | undefined =
    typeof raw.workflowId === 'string' ? raw.workflowId : undefined;

  if (raw.mission !== undefined) {
    if (!raw.mission || typeof raw.mission !== 'object' || Array.isArray(raw.mission)) {
      return jsonError(400, 'invalid_mission', 'mission must be a JSON object');
    }
    const missionRaw = raw.mission as Record<string, unknown>;
    const full = Mission.safeParse(missionRaw);
    const mission = full.success
      ? full.data
      : createMission({
          name: typeof missionRaw.name === 'string' ? missionRaw.name : 'untitled',
          owner: typeof missionRaw.owner === 'string' ? missionRaw.owner : 'runtime',
          objective:
            typeof missionRaw.objective === 'string'
              ? missionRaw.objective
              : 'mission orchestration',
          ...(typeof missionRaw.description === 'string'
            ? { description: missionRaw.description }
            : {}),
          ...(typeof missionRaw.status === 'string' ? { status: missionRaw.status as never } : {}),
          ...(typeof missionRaw.riskLevel === 'string'
            ? { riskLevel: missionRaw.riskLevel as RiskLevel }
            : {}),
          ...(Array.isArray(missionRaw.successCriteria)
            ? { successCriteria: missionRaw.successCriteria as string[] }
            : {}),
          ...(missionRaw.metadata &&
          typeof missionRaw.metadata === 'object' &&
          !Array.isArray(missionRaw.metadata)
            ? { metadata: missionRaw.metadata as Record<string, unknown> }
            : {}),
        });
    if (!(await mayUseMission(cp, workTenantId, mission.missionId))) {
      return missionDeniedResponse(mission.missionId);
    }
    if (rewrites(cp, await cp.dataLayer.missions.get(mission.missionId), mission)) {
      return jsonError(409, 'mission_exists', 'mission is already stored; update it with PATCH');
    }
    await cp.dataLayer.missions.save(mission);
    missionId = mission.missionId;
  } else if (missionId && !(await mayUseMission(cp, workTenantId, missionId))) {
    return missionDeniedResponse(missionId);
  }

  if (raw.workflow !== undefined) {
    if (!raw.workflow || typeof raw.workflow !== 'object' || Array.isArray(raw.workflow)) {
      return jsonError(400, 'invalid_workflow', 'workflow must be a JSON object');
    }
    const workflowRaw = raw.workflow as Record<string, unknown>;
    const full = Workflow.safeParse(workflowRaw);
    let workflow;
    if (full.success) {
      workflow = full.data;
    } else {
      if (!Array.isArray(workflowRaw.steps) || typeof workflowRaw.name !== 'string') {
        return jsonError(
          400,
          'invalid_workflow',
          'inline workflow requires name and steps[]',
        );
      }
      try {
        workflow = createWorkflow({
          name: workflowRaw.name,
          steps: workflowRaw.steps as never,
          ...(typeof workflowRaw.description === 'string'
            ? { description: workflowRaw.description }
            : {}),
          ...(typeof workflowRaw.version === 'string'
            ? { version: workflowRaw.version }
            : {}),
          ...(workflowRaw.metadata &&
          typeof workflowRaw.metadata === 'object' &&
          !Array.isArray(workflowRaw.metadata)
            ? { metadata: workflowRaw.metadata as Record<string, unknown> }
            : {}),
        });
      } catch (err) {
        return jsonError(
          400,
          'invalid_workflow',
          err instanceof Error ? err.message : 'invalid workflow',
        );
      }
    }
    if (rewrites(cp, await cp.dataLayer.workflows.get(workflow.workflowId), workflow)) {
      return jsonError(409, 'workflow_exists', 'workflow is already stored; use a new workflowId');
    }
    await cp.dataLayer.workflows.save(workflow);
    workflowId = workflow.workflowId;
  }

  if (!missionId || !workflowId) {
    return jsonError(
      400,
      'missing_ids',
      'missionId+workflowId or inline mission+workflow are required',
    );
  }

  const stepPayloads =
    raw.stepPayloads && typeof raw.stepPayloads === 'object' && !Array.isArray(raw.stepPayloads)
      ? (raw.stepPayloads as Record<string, Record<string, unknown>>)
      : undefined;
  const metadataInput = withoutRuntimeOnlyMetadata(raw.metadata);
  const autoContinue = metadataInput['operatorLoopAutoContinue'] === true;
  const requestIdPrefix = typeof raw.requestIdPrefix === 'string'
    ? raw.requestIdPrefix : autoContinue ? newRequestId() : undefined;

  const runMetadata: Record<string, unknown> = {
    ...metadataInput,
    ...(workTenantId ? { tenantId: workTenantId } : {}),
  };
  delete runMetadata['operatorLoopContinuation'];
  // Saved in each governed command snapshot; a later approval has everything
  // needed to continue the same mission, including after Runtime restarts.
  if (autoContinue) {
    runMetadata['operatorLoopContinuation'] = { stepPayloads: stepPayloads ?? {}, requestIdPrefix };
  }

  let result: MissionOrchestrationResult;
  try {
    result = await cp.missionOrchestrator.run({
      missionId,
      workflowId,
      actor,
      ...(stepPayloads ? { stepPayloads } : {}),
      ...(typeof raw.resumeFromStep === 'number' ? { resumeFromStep: raw.resumeFromStep } : {}),
      ...(resuming && typeof raw.rootExecutionId === 'string'
        ? { rootExecutionId: raw.rootExecutionId as never }
        : {}),
      ...(resuming && typeof raw.parentExecutionId === 'string'
        ? { parentExecutionId: raw.parentExecutionId as never }
        : {}),
      ...(requestIdPrefix ? { requestIdPrefix } : {}),
      ...(submitterTenantId ? { tenantId: submitterTenantId } : {}),
      ...(Object.keys(runMetadata).length > 0 ? { metadata: runMetadata } : {}),
    });
  } catch (err) {
    if (err instanceof RequestIdInUseError) return missionStepInUseResponse();
    throw err;
  }

  const persistedSteps = await persistMissionSteps(cp, result, actor, submitterTenantId);

  logger.info('gateway_mission_run', {
    operation: 'POST /v1/missions/run',
    mission_id: result.mission.missionId,
    workflow_id: result.workflow.workflowId,
    root_execution_id: result.rootExecutionId,
    status: result.status,
    steps: String(result.steps.length),
  });

  return {
    status:
      result.status === 'denied'
        ? 403
        : result.status === 'awaiting_approval'
          ? 202
          : result.status === 'failed'
            ? 500
            : 200,
    body: {
      status: result.status,
      ...missionRefusal(result),
      rootExecutionId: result.rootExecutionId,
      stoppedAtStep: result.stoppedAtStep ?? null,
      steps: persistedSteps,
      mission: result.mission,
      workflow: result.workflow,
    },
  };
}

/** Why a denied step was refused: the check before it, or policy itself. */
function stepRefusal({ status, orchestration }: MissionStepResult): { code: string; reason: string } | null {
  if (status !== 'denied') return null;
  return orchestration.refusal
    ? { code: orchestration.refusal.code, reason: orchestration.refusal.reason }
    : { code: 'policy_denied', reason: orchestration.decision.reason };
}

/** The same `error` and `message` a refused approval answers with. */
function missionRefusal(result: MissionOrchestrationResult): { error?: string; message?: string } {
  const last = result.steps.at(-1);
  const refusal = last && stepRefusal(last);
  return refusal ? { error: refusal.code, message: refusal.reason } : {};
}

async function persistMissionSteps(
  cp: ControlPlane,
  result: MissionOrchestrationResult,
  actor: Actor,
  submitterTenantId?: string,
) {
  const agent = actor.actorType === 'agent' ? (actor as AgentActor) : undefined;
  const persistedSteps = [];
  for (const step of result.steps) {
    const existing = await cp.dataLayer.executions.getByRunId(step.orchestration.run.runId);
    const refusal = stepRefusal(step);
    const execution = createExecutionObject({
      run: step.orchestration.run,
      agent,
      result: step.orchestration.result,
      executionId: step.executionId,
      parentExecutionId: step.parentExecutionId,
      rootExecutionId: step.rootExecutionId,
      tenantId: agent?.tenantId ?? submitterTenantId,
      companyId: agent?.companyId,
      ventureId: agent?.ventureId,
      projectId: agent?.projectId,
      auditTrace: [
        ...(existing?.auditTrace ?? []),
        ...(step.orchestration.approval ? [{
          at: step.orchestration.approval.requestedAt,
          event: 'approval.requested',
          detail: {
            approvalId: step.orchestration.approval.approvalId,
            reason: step.orchestration.approval.reason,
            riskLevel: step.orchestration.approval.riskLevel,
          },
        }] : []),
        ...(refusal && !existing?.auditTrace.some((e) => e.event === 'execution.refused')
          ? [{ at: step.orchestration.run.updatedAt, event: 'execution.refused', detail: { ...refusal } }]
          : []),
      ],
      metadata: {
        ...(existing?.metadata ?? {}),
        missionStepIndex: step.stepIndex,
        missionStepName: step.step.name,
      },
    });
    const persisted = await persistExecutionWithTrustScore(
      (e) => cp.dataLayer.executions.save(e),
      (id) => cp.dataLayer.evaluations?.getByExecutionId?.(id as never),
      {
        execution,
        agent,
        authorizeDecision:
          step.status === 'denied'
            ? 'DENY'
            : step.status === 'awaiting_approval'
              ? 'REQUIRE_APPROVAL'
              : 'ALLOW',
        gateRequired: step.status === 'awaiting_approval',
      },
    );
    if (step.orchestration.approval) {
      await bindApprovalToExecution(cp, step.orchestration.approval, {
        executionId: persisted.executionId,
        tenantId: persisted.tenantId,
        missionId: step.orchestration.run.missionId,
      });
    }
    persistedSteps.push({
      stepIndex: step.stepIndex,
      stepName: step.step.name,
      capability: step.step.capability,
      status: step.status,
      executionId: persisted.executionId,
      parentExecutionId: step.parentExecutionId ?? null,
      rootExecutionId: step.rootExecutionId,
      runId: step.orchestration.run.runId,
      approvalId: step.orchestration.approval?.approvalId ?? null,
      result: step.orchestration.result ?? null,
      refusal,
      agentTrustScore: persisted.metadata?.['agentTrustScore'] ?? null,
    });
  }

  return persistedSteps;
}

async function listServices(
  cp: ControlPlane,
  status: 'active' | 'deprecated' | 'all',
): Promise<GatewayResponse> {
  const services = await cp.dataLayer.services.list(status);
  return { status: 200, body: { services, count: services.length } };
}

async function getService(serviceKey: string, cp: ControlPlane): Promise<GatewayResponse> {
  const keyParsed = ServiceKey.safeParse(serviceKey);
  if (!keyParsed.success) {
    return jsonError(
      400,
      'invalid_service_key',
      'serviceKey must be name@version, e.g. revenue.lead.research@1',
    );
  }
  const service = await cp.dataLayer.services.getByKey(keyParsed.data);
  if (!service) {
    return jsonError(404, 'service_not_found', `service ${keyParsed.data} not in catalog`);
  }
  return { status: 200, body: { service } };
}

// ── IE-001 Implementation Engine ────────────────────────────────────────────

async function loadImplementationForTenant(
  caseIdRaw: string,
  callerTenant: string,
  cp: ControlPlane,
): Promise<{ caseRecord: ImplementationCase } | GatewayResponse> {
  const parsed = ImplementationCaseId.safeParse(caseIdRaw);
  if (!parsed.success) {
    return jsonError(
      400,
      'invalid_case_id',
      'caseId must be an ImplementationCaseId (icase_…)',
    );
  }
  const caseRecord = await cp.dataLayer.implementationCases.get(parsed.data);
  if (!caseRecord) {
    return jsonError(404, 'case_not_found', `implementation case ${caseIdRaw} not found`);
  }
  if (caseRecord.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot access case owned by ${caseRecord.tenantId}`,
    );
  }
  return { caseRecord };
}

async function createImplementation(
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to create implementation cases (IE-001)',
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'implementation body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  if (raw.tenantId && raw.tenantId !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot create cases for ${String(raw.tenantId)}`,
    );
  }
  try {
    const caseRecord = createImplementationCase({
      tenantId: callerTenant,
      clientRef: String(raw.clientRef ?? ''),
      clientName: String(raw.clientName ?? ''),
      ownerId: String(raw.ownerId ?? ''),
      ...(typeof raw.commercialStatus === 'string'
        ? { commercialStatus: raw.commercialStatus as never }
        : {}),
      ...(typeof raw.nextAction === 'string' ? { nextAction: raw.nextAction } : {}),
      ...(raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
        ? { metadata: raw.metadata as Record<string, unknown> }
        : {}),
    });
    await cp.dataLayer.implementationCases.save(caseRecord);
    return { status: 201, body: { case: caseRecord } };
  } catch (err) {
    return jsonError(
      400,
      'invalid_implementation',
      err instanceof Error ? err.message : 'failed to create implementation case',
    );
  }
}

async function listImplementations(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to list implementation cases (IE-001)',
    );
  }
  const params = new URL(url, 'http://localhost').searchParams;
  const queryTenant = params.get('tenantId');
  if (queryTenant && queryTenant !== callerTenant) {
    return jsonError(
      403,
      'tenant_isolation_denied',
      `caller tenant ${callerTenant} cannot list cases for ${queryTenant}`,
    );
  }
  const deliveryStatus = params.get('deliveryStatus') ?? undefined;
  const cases = await cp.dataLayer.implementationCases.listForTenant(callerTenant, {
    deliveryStatus: deliveryStatus ?? undefined,
  });
  return { status: 200, body: { cases, count: cases.length } };
}

async function getImplementation(
  caseIdRaw: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to read implementation cases (IE-001)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  return { status: 200, body: { case: loaded.caseRecord } };
}

async function submitImplementationIntake(
  caseIdRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to submit intake (IE-001)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'intake body must be a JSON object');
  }
  const intakeParsed = ImplementationIntake.safeParse(body);
  if (!intakeParsed.success) {
    return jsonError(
      400,
      'invalid_intake',
      intakeParsed.error.issues.map((i) => i.message).join('; '),
    );
  }
  try {
    const updated = applyIntake(loaded.caseRecord, intakeParsed.data);
    await cp.dataLayer.implementationCases.save(updated);
    return {
      status: 200,
      body: {
        case: updated,
        recommendation: updated.recommendation,
      },
    };
  } catch (err) {
    return jsonError(
      409,
      'illegal_transition',
      err instanceof Error ? err.message : 'intake rejected',
    );
  }
}

async function upsertImplementationBlueprint(
  caseIdRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to draft blueprints (IE-001)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'blueprint body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  const packageParsed = ImplementationPackage.safeParse(
    raw.packageKey ??
      loaded.caseRecord.recommendation?.humanOverridePackage ??
      loaded.caseRecord.recommendation?.recommendedPackage,
  );
  if (!packageParsed.success) {
    return jsonError(
      400,
      'invalid_package',
      'packageKey required (or complete intake with a recommendable package first)',
    );
  }
  const deliveryOwner =
    typeof raw.deliveryOwner === 'string' && raw.deliveryOwner.trim()
      ? raw.deliveryOwner
      : loaded.caseRecord.ownerId;

  try {
    let blueprint: SolutionBlueprint;
    if (raw.blueprint && typeof raw.blueprint === 'object') {
      const drafted = draftBlueprintFromCase({
        caseRecord: loaded.caseRecord,
        packageKey: packageParsed.data,
        deliveryOwner,
      });
      const merged = SolutionBlueprint.safeParse({
        ...drafted,
        ...(raw.blueprint as object),
        version: drafted.version,
        packageKey: packageParsed.data,
        status: 'draft',
        approvedAt: undefined,
        approvedBy: undefined,
        updatedAt: new Date().toISOString(),
      });
      if (!merged.success) {
        return jsonError(
          400,
          'invalid_blueprint',
          merged.error.issues.map((i) => i.message).join('; '),
        );
      }
      blueprint = merged.data;
    } else {
      blueprint = draftBlueprintFromCase({
        caseRecord: loaded.caseRecord,
        packageKey: packageParsed.data,
        deliveryOwner,
        overrides:
          raw.overrides && typeof raw.overrides === 'object'
            ? (raw.overrides as Partial<SolutionBlueprint>)
            : undefined,
      });
    }
    const updated = attachBlueprintDraft(loaded.caseRecord, blueprint);
    await cp.dataLayer.implementationCases.save(updated);
    return { status: 200, body: { case: updated, blueprint: updated.blueprint } };
  } catch (err) {
    return jsonError(
      409,
      'illegal_transition',
      err instanceof Error ? err.message : 'blueprint draft rejected',
    );
  }
}

async function approveImplementationBlueprint(
  caseIdRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to approve blueprints (IE-001)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  const raw =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const approvedBy =
    typeof raw.approvedBy === 'string' && raw.approvedBy.trim()
      ? raw.approvedBy
      : loaded.caseRecord.ownerId;
  try {
    const updated = approveBlueprint(loaded.caseRecord, approvedBy);
    await cp.dataLayer.implementationCases.save(updated);
    return { status: 200, body: { case: updated, blueprint: updated.blueprint } };
  } catch (err) {
    return jsonError(
      409,
      'illegal_transition',
      err instanceof Error ? err.message : 'blueprint approval rejected',
    );
  }
}

// ── IE-002 Provisioning + Activation Gate ───────────────────────────────────

async function startImplementationProvisioning(
  caseIdRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to start provisioning (IE-002)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  const raw =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const startedBy =
    typeof raw.startedBy === 'string' && raw.startedBy.trim()
      ? raw.startedBy
      : loaded.caseRecord.ownerId;
  try {
    const updated = startProvisioning(loaded.caseRecord, startedBy);
    await cp.dataLayer.implementationCases.save(updated);
    return { status: 200, body: { case: updated } };
  } catch (err) {
    return jsonError(
      409,
      'illegal_transition',
      err instanceof Error ? err.message : 'start provisioning rejected',
    );
  }
}

async function updateImplementationProvisioningStep(
  caseIdRaw: string,
  stepKeyRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to update provisioning steps (IE-002)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  const keyParsed = ProvisioningStepKey.safeParse(stepKeyRaw);
  if (!keyParsed.success) {
    return jsonError(400, 'invalid_step', `unknown provisioning step ${stepKeyRaw}`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'step body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  const statusParsed = ProvisioningStepStatus.safeParse(raw.status);
  if (!statusParsed.success) {
    return jsonError(400, 'invalid_status', 'status must be a ProvisioningStepStatus');
  }
  try {
    const updated = updateProvisioningStep(loaded.caseRecord, {
      key: keyParsed.data,
      status: statusParsed.data,
      ...(typeof raw.evidence === 'string' ? { evidence: raw.evidence } : {}),
      ...(typeof raw.completedBy === 'string'
        ? { completedBy: raw.completedBy }
        : {}),
      ...(typeof raw.blockReason === 'string'
        ? { blockReason: raw.blockReason }
        : {}),
    });
    await cp.dataLayer.implementationCases.save(updated);
    return { status: 200, body: { case: updated } };
  } catch (err) {
    return jsonError(
      409,
      'illegal_transition',
      err instanceof Error ? err.message : 'step update rejected',
    );
  }
}

/**
 * Config-presence / evidence probes for P0 gates (GHL + model).
 * Does not auto-provision. When probe ok + confirm, marks step verified.
 */
function probeGhlReadiness(raw: Record<string, unknown>): {
  ok: boolean;
  evidence: string;
  missing: string[];
} {
  const apiKey =
    process.env.AION_GHL_API_KEY ||
    process.env.GHL_API_KEY ||
    (typeof raw.apiKeyPresent === 'boolean' && raw.apiKeyPresent ? 'provided' : '');
  const locationId =
    (typeof raw.locationId === 'string' && raw.locationId.trim()) ||
    process.env.AION_GHL_LOCATION_ID ||
    process.env.GHL_LOCATION_ID ||
    '';
  const missing: string[] = [];
  if (!apiKey) missing.push('ghl_api_key');
  if (!locationId) missing.push('ghl_location_id');
  const ok = missing.length === 0;
  return {
    ok,
    missing,
    evidence: ok
      ? `GHL readiness probe ok — locationId=${locationId} (api key present; Phase A live backend selectable; live CRM call not performed in probe)`
      : `GHL readiness probe failed — missing ${missing.join(', ')}`,
  };
}

function probeModelReadiness(raw: Record<string, unknown>): {
  ok: boolean;
  evidence: string;
  missing: string[];
} {
  const provider =
    (typeof raw.provider === 'string' && raw.provider.trim()) ||
    process.env.AION_MODEL_PROVIDER ||
    '';
  const hasKey = Boolean(
    process.env.OPENAI_API_KEY ||
      process.env.ANTHROPIC_API_KEY ||
      process.env.AION_MODEL_API_KEY ||
      (typeof raw.apiKeyPresent === 'boolean' && raw.apiKeyPresent),
  );
  const missing: string[] = [];
  if (!provider && !hasKey) missing.push('model_provider_or_api_key');
  else if (!hasKey && provider) {
    // Provider named but no key in env — still allow explicit apiKeyPresent.
    if (!(typeof raw.apiKeyPresent === 'boolean' && raw.apiKeyPresent)) {
      missing.push('model_api_key');
    }
  }
  const ok = missing.length === 0;
  const resolvedProvider = provider || (hasKey ? 'env-configured' : 'none');
  return {
    ok,
    missing,
    evidence: ok
      ? `Model readiness probe ok — provider=${resolvedProvider} (capability call not performed)`
      : `Model readiness probe failed — missing ${missing.join(', ')}`,
  };
}

async function probeImplementationProvisioningStep(
  caseIdRaw: string,
  stepKeyRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required for provisioning probes (IE-002)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  if (stepKeyRaw !== 'ghl_connection' && stepKeyRaw !== 'model_access') {
    return jsonError(
      400,
      'probe_unsupported',
      'only ghl_connection and model_access support probes in IE-002',
    );
  }
  const raw =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const probe =
    stepKeyRaw === 'ghl_connection' ? probeGhlReadiness(raw) : probeModelReadiness(raw);
  const completedBy =
    typeof raw.completedBy === 'string' && raw.completedBy.trim()
      ? raw.completedBy
      : loaded.caseRecord.ownerId;
  const confirm = raw.confirm === true;

  if (!confirm) {
    return {
      status: 200,
      body: {
        probe: { step: stepKeyRaw, ...probe },
        case: loaded.caseRecord,
        hint: 'Re-POST with confirm:true to record verified/blocked from probe result',
      },
    };
  }

  try {
    let working = loaded.caseRecord;
    if (working.deliveryStatus === 'blueprint_approved') {
      working = startProvisioning(working, completedBy);
    }
    const updated = updateProvisioningStep(working, {
      key: stepKeyRaw as 'ghl_connection' | 'model_access',
      status: probe.ok ? 'verified' : 'blocked',
      evidence: probe.evidence,
      completedBy,
      ...(probe.ok ? {} : { blockReason: probe.evidence }),
    });
    await cp.dataLayer.implementationCases.save(updated);
    return {
      status: 200,
      body: { probe: { step: stepKeyRaw, ...probe }, case: updated },
    };
  } catch (err) {
    return jsonError(
      409,
      'illegal_transition',
      err instanceof Error ? err.message : 'probe apply rejected',
    );
  }
}

async function markImplementationActivationReady(
  caseIdRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to mark activation ready (IE-002)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  const raw =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const markedBy =
    typeof raw.markedBy === 'string' && raw.markedBy.trim()
      ? raw.markedBy
      : loaded.caseRecord.ownerId;
  try {
    const updated = markActivationReady(loaded.caseRecord, markedBy);
    await cp.dataLayer.implementationCases.save(updated);
    return { status: 200, body: { case: updated } };
  } catch (err) {
    return jsonError(
      409,
      'illegal_transition',
      err instanceof Error ? err.message : 'activation ready rejected',
    );
  }
}

async function activateImplementationCase(
  caseIdRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required to activate implementations (IE-002)',
    );
  }
  const loaded = await loadImplementationForTenant(caseIdRaw, callerTenant, cp);
  if ('status' in loaded) return loaded;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'activate body must include approvedBy');
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.approvedBy !== 'string' || !raw.approvedBy.trim()) {
    return jsonError(400, 'approved_by_required', 'activate requires approvedBy (human gate)');
  }
  try {
    const updated = activateImplementation(loaded.caseRecord, raw.approvedBy.trim());
    await cp.dataLayer.implementationCases.save(updated);
    return { status: 200, body: { case: updated } };
  } catch (err) {
    return jsonError(
      409,
      'illegal_transition',
      err instanceof Error ? err.message : 'activation rejected',
    );
  }
}

// ── Durable outcomes + revenue sessions (ADR-003 host surface) ──────────────

/**
 * Tenant boundary for outcomes. Outcomes carry no tenant column, so ownership
 * is derived the same way as for the records they hang off:
 *  - runId → the run's Execution Object tenant (same rule as execution reads:
 *    an execution owned by another tenant is DENY; an untenanted legacy one is
 *    not);
 *  - missionId → the mission must be one of the caller tenant's missions (same
 *    rule as PATCH /v1/missions/:id).
 * The x-aion-tenant-id header is required and must be within the Principal's
 * bound tenants.
 */
async function assertOutcomeTenantAccess(
  cp: ControlPlane,
  req: IncomingMessage,
  scope: { runId?: string; missionId?: string },
): Promise<GatewayResponse | null> {
  const callerTenant = callerTenantId(req);
  if (!callerTenant) {
    return jsonError(
      403,
      'tenant_required',
      'x-aion-tenant-id header is required for outcomes',
    );
  }
  const principal = principalContext.getStore() ?? null;
  const tenantDenied = assertPrincipalTenantAccess(principal, callerTenant, { requireTenant: true });
  if (tenantDenied) return authDeniedResponse(tenantDenied);

  if (scope.runId) {
    if (!(await ownsRun(cp, callerTenant, scope.runId))) {
      return jsonError(
        403,
        'tenant_isolation_denied',
        `caller tenant ${callerTenant} cannot access outcomes for run ${scope.runId}`,
      );
    }
    const execution = await cp.dataLayer.executions.getByRunId(scope.runId as never);
    if (execution?.tenantId && execution.tenantId !== callerTenant) {
      return jsonError(
        403,
        'tenant_isolation_denied',
        `caller tenant ${callerTenant} cannot access outcomes for run ${scope.runId}`,
      );
    }
  }
  if (scope.missionId) {
    const tenantMissions = await cp.dataLayer.missions.listForTenant(callerTenant);
    if (!tenantMissions.some((m) => m.missionId === scope.missionId)) {
      return jsonError(
        403,
        'tenant_isolation_denied',
        `caller tenant ${callerTenant} cannot access outcomes for mission ${scope.missionId}`,
      );
    }
  }
  return null;
}

/**
 * Create a durable business outcome via Data. When an Execution Object already
 * exists for the run and has no outcomeId, link the minted id (field already
 * on the Execution Object contract — no schema invention).
 */
async function createOutcome(
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'outcome body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  const runParsed = RunId.safeParse(raw.runId);
  if (!runParsed.success) {
    return jsonError(400, 'invalid_run_id', 'runId must be a Core RunId');
  }
  let missionId: string | undefined;
  if (raw.missionId !== undefined) {
    const missionParsed = MissionId.safeParse(raw.missionId);
    if (!missionParsed.success) {
      return jsonError(400, 'invalid_mission_id', 'missionId must be a Core MissionId');
    }
    missionId = missionParsed.data;
  }
  let status: OutcomeStatus | undefined;
  if (raw.status !== undefined) {
    const statusParsed = OutcomeStatus.safeParse(raw.status);
    if (!statusParsed.success) {
      return jsonError(400, 'invalid_status', 'status must be a Core OutcomeStatus');
    }
    status = statusParsed.data;
  }
  if (raw.value !== undefined && typeof raw.value !== 'number') {
    return jsonError(400, 'invalid_value', 'value must be a number when provided');
  }
  if (raw.currency !== undefined && typeof raw.currency !== 'string') {
    return jsonError(400, 'invalid_currency', 'currency must be a string when provided');
  }
  if (
    raw.metadata !== undefined &&
    (typeof raw.metadata !== 'object' || raw.metadata === null || Array.isArray(raw.metadata))
  ) {
    return jsonError(400, 'invalid_metadata', 'metadata must be a JSON object when provided');
  }
  const denied = await assertOutcomeTenantAccess(cp, req, {
    runId: runParsed.data,
    ...(missionId ? { missionId } : {}),
  });
  if (denied) return denied;

  const outcome = await cp.dataLayer.outcomes.create({
    runId: runParsed.data,
    ...(missionId ? { missionId: missionId as never } : {}),
    ...(status ? { status } : {}),
    ...(typeof raw.outcomeType === 'string' ? { outcomeType: raw.outcomeType } : {}),
    ...(typeof raw.externalReference === 'string'
      ? { externalReference: raw.externalReference }
      : {}),
    ...(typeof raw.value === 'number' ? { value: raw.value } : {}),
    ...(typeof raw.currency === 'string' ? { currency: raw.currency } : {}),
    ...(typeof raw.measuredAt === 'string' ? { measuredAt: raw.measuredAt } : {}),
    ...(raw.metadata && typeof raw.metadata === 'object'
      ? { metadata: raw.metadata as Record<string, unknown> }
      : {}),
  });

  // Optional link — only when the execution row exists and outcomeId is unset.
  const execution = await cp.dataLayer.executions.getByRunId(outcome.runId);
  if (execution && !execution.outcomeId) {
    await cp.dataLayer.executions.save({
      ...execution,
      outcomeId: outcome.outcomeId,
      updatedAt: new Date().toISOString(),
    });
  }

  return { status: 201, body: { outcome } };
}

async function getOutcome(
  outcomeIdRaw: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const parsed = OutcomeId.safeParse(outcomeIdRaw);
  if (!parsed.success) {
    return jsonError(400, 'invalid_outcome_id', 'outcomeId must be a Core OutcomeId');
  }
  const outcome = await cp.dataLayer.outcomes.get(parsed.data);
  if (!outcome) {
    return jsonError(404, 'outcome_not_found', `outcome ${outcomeIdRaw} not found`);
  }
  const denied = await assertOutcomeTenantAccess(cp, req, {
    runId: outcome.runId,
    ...(outcome.missionId ? { missionId: outcome.missionId } : {}),
  });
  if (denied) return denied;
  return { status: 200, body: { outcome } };
}

async function listOutcomes(
  url: string,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const params = new URL(url, 'http://localhost').searchParams;
  const runIdRaw = params.get('runId');
  const missionIdRaw = params.get('missionId');
  if (runIdRaw && missionIdRaw) {
    return jsonError(
      400,
      'ambiguous_query',
      'provide exactly one of runId or missionId',
    );
  }
  if (runIdRaw) {
    const parsed = RunId.safeParse(runIdRaw);
    if (!parsed.success) {
      return jsonError(400, 'invalid_run_id', 'runId must be a Core RunId');
    }
    const denied = await assertOutcomeTenantAccess(cp, req, { runId: parsed.data });
    if (denied) return denied;
    const outcomes = await cp.dataLayer.outcomes.listByRun(parsed.data);
    return { status: 200, body: { outcomes, count: outcomes.length } };
  }
  if (missionIdRaw) {
    const parsed = MissionId.safeParse(missionIdRaw);
    if (!parsed.success) {
      return jsonError(400, 'invalid_mission_id', 'missionId must be a Core MissionId');
    }
    const denied = await assertOutcomeTenantAccess(cp, req, { missionId: parsed.data });
    if (denied) return denied;
    const outcomes = await cp.dataLayer.outcomes.listByMission(parsed.data);
    return { status: 200, body: { outcomes, count: outcomes.length } };
  }
  return jsonError(
    400,
    'query_required',
    'GET /v1/outcomes requires runId or missionId',
  );
}

async function patchOutcome(
  outcomeIdRaw: string,
  body: unknown,
  cp: ControlPlane,
  req: IncomingMessage,
): Promise<GatewayResponse> {
  const parsed = OutcomeId.safeParse(outcomeIdRaw);
  if (!parsed.success) {
    return jsonError(400, 'invalid_outcome_id', 'outcomeId must be a Core OutcomeId');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'outcome patch must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  const patch: {
    status?: OutcomeStatus;
    outcomeType?: string;
    externalReference?: string;
    value?: number;
    currency?: string;
    measuredAt?: string;
    metadata?: Record<string, unknown>;
  } = {};
  if (raw.status !== undefined) {
    const statusParsed = OutcomeStatus.safeParse(raw.status);
    if (!statusParsed.success) {
      return jsonError(400, 'invalid_status', 'status must be a Core OutcomeStatus');
    }
    patch.status = statusParsed.data;
  }
  if (typeof raw.outcomeType === 'string') patch.outcomeType = raw.outcomeType;
  if (typeof raw.externalReference === 'string') {
    patch.externalReference = raw.externalReference;
  }
  if (raw.value !== undefined) {
    if (typeof raw.value !== 'number') {
      return jsonError(400, 'invalid_value', 'value must be a number when provided');
    }
    patch.value = raw.value;
  }
  if (typeof raw.currency === 'string') patch.currency = raw.currency;
  if (typeof raw.measuredAt === 'string') patch.measuredAt = raw.measuredAt;
  if (raw.metadata !== undefined) {
    if (typeof raw.metadata !== 'object' || raw.metadata === null || Array.isArray(raw.metadata)) {
      return jsonError(400, 'invalid_metadata', 'metadata must be a JSON object when provided');
    }
    patch.metadata = raw.metadata as Record<string, unknown>;
  }
  if (Object.keys(patch).length === 0) {
    return jsonError(400, 'empty_patch', 'outcome patch must include at least one field');
  }
  const existing = await cp.dataLayer.outcomes.get(parsed.data);
  if (!existing) {
    return jsonError(404, 'outcome_not_found', `outcome ${outcomeIdRaw} not found`);
  }
  const denied = await assertOutcomeTenantAccess(cp, req, {
    runId: existing.runId,
    ...(existing.missionId ? { missionId: existing.missionId } : {}),
  });
  if (denied) return denied;
  const outcome = await cp.dataLayer.outcomes.update(parsed.data, patch);
  return { status: 200, body: { outcome } };
}

async function createRevenueSession(
  body: unknown,
  cp: ControlPlane,
): Promise<GatewayResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'revenue session body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) {
    return jsonError(400, 'session_id_required', 'sessionId is required');
  }
  if (raw.checkpoint === undefined) {
    return jsonError(400, 'checkpoint_required', 'checkpoint is required');
  }
  const sessionId = raw.sessionId.trim();
  try {
    await cp.dataLayer.revenueSessions.create(sessionId, raw.checkpoint);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/duplicate|unique|already exists/i.test(message)) {
      return jsonError(409, 'session_exists', `revenue session ${sessionId} already exists`);
    }
    throw err;
  }
  const session = await cp.dataLayer.revenueSessions.get(sessionId);
  return { status: 201, body: { session } };
}

async function getRevenueSession(
  sessionId: string,
  cp: ControlPlane,
): Promise<GatewayResponse> {
  const session = await cp.dataLayer.revenueSessions.get(sessionId);
  if (!session) {
    return jsonError(404, 'session_not_found', `revenue session ${sessionId} not found`);
  }
  return { status: 200, body: { session } };
}

async function putRevenueSession(
  sessionId: string,
  body: unknown,
  cp: ControlPlane,
): Promise<GatewayResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'revenue session body must be a JSON object');
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision)) {
    return jsonError(400, 'revision_required', 'revision (integer) is required');
  }
  const existing = await cp.dataLayer.revenueSessions.get(sessionId);
  if (!existing) {
    return jsonError(404, 'session_not_found', `revenue session ${sessionId} not found`);
  }
  if (existing.finalRecord !== null && existing.finalRecord !== undefined) {
    return jsonError(409, 'session_finalized', `revenue session ${sessionId} is finalized`);
  }
  // Schema XOR: active rows keep checkpoint; finalization clears it.
  const finalRecord =
    raw.finalRecord !== undefined ? raw.finalRecord : existing.finalRecord;
  const checkpoint =
    raw.checkpoint !== undefined
      ? raw.checkpoint
      : raw.finalRecord !== undefined
        ? null
        : existing.checkpoint;

  try {
    await cp.dataLayer.revenueSessions.save({
      sessionId,
      checkpoint,
      finalRecord,
      revision: raw.revision,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/stale or finalized/i.test(message)) {
      return jsonError(409, 'stale_or_finalized', message);
    }
    throw err;
  }
  const session = await cp.dataLayer.revenueSessions.get(sessionId);
  return { status: 200, body: { session } };
}

async function listRevenueSessions(
  url: string,
  cp: ControlPlane,
): Promise<GatewayResponse> {
  const status = new URL(url, 'http://localhost').searchParams.get('status');
  if (status === 'active') {
    const sessionIds = await cp.dataLayer.revenueSessions.listActive();
    return { status: 200, body: { sessionIds, count: sessionIds.length } };
  }
  if (status === 'finalized') {
    const records = await cp.dataLayer.revenueSessions.listFinalized();
    return { status: 200, body: { records, count: records.length } };
  }
  return jsonError(
    400,
    'invalid_status',
    'GET /v1/revenue-sessions requires status=active|finalized',
  );
}
