/**
 * UIF-002 — server-only connector admission and scoped read seam.
 * No HTTP route, registration, dispatch or permission issuance lives here.
 * Existing Sentinel/gateway authentication supplies Principal; Data supplies a
 * fresh operator-provisioned binding and durable Actor; Core remains policy.
 */
import { ActorId, RunId, ExecutionId, PermissionEvaluator, capability, registryAllowsExecution, type Actor } from '@aion/core';
import { principalHasRole, assertPrincipalTenantAccess } from '../auth/authenticate.js';
import type { AuthMode, Principal } from '../auth/types.js';
import { currentTenantId } from '../tenant-context.js';

// Structural candidate port; the isolated compatibility job checks both
// enumerations against exact-head Data. The serving Data pin is not changed.
export const CONNECTOR_SOURCES = ['paperclip', 'forge', 'herdr', 'action-engine', 'agent-os'] as const;
export const CONNECTOR_ACTIONS = ['reference.read', 'intent.submit'] as const;
export type ConnectorSource = typeof CONNECTOR_SOURCES[number];
export type ConnectorAction = typeof CONNECTOR_ACTIONS[number];

export interface ConnectorScope {
  tenantId: string;
  source: ConnectorSource;
  sourceInstance: string;
  principalId: string;
  actorId: string;
  principalKind: 'service' | 'agent-worker';
}
export interface ConnectorRegistryDependencies {
  authMode: AuthMode;
  bindings: { getActive(key: ConnectorScope): Promise<unknown> };
  actors: { get(id: Actor['actorId']): Promise<Actor | undefined> };
  links: { get(key: Pick<ConnectorScope, 'tenantId'|'source'|'sourceInstance'> & { externalRef: string }): Promise<unknown> };
  /** Clock override for deterministic tests only. */
  now?: () => number;
}
type RequestedAction = { source: ConnectorSource; sourceInstance: string } & (
  { operation: 'reference.read' } | { operation: 'intent.submit'; capability: string }
);
interface Admission {
  readonly scope: Readonly<ConnectorScope>;
  readonly operation: ConnectorAction;
  readonly capability?: string;
  readonly bindingVersion: number;
  readonly expiresAt: string;
}
type Denied = { ok: false; status: 400|401|403|404|503; code: 'invalid_connector_request'|'auth_required'|'connector_denied'|'reference_unavailable'|'connector_unavailable' };
export type AdmissionResult = { ok: true; admission: Admission } | Denied;
export type ReferenceResult = { ok: true; reference: { externalRef: string; runId: string; executionId: string } } | Denied;

const scopedId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const identityId = /^[A-Za-z0-9._:/-]{1,128}$/;
const capabilityPattern = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const evaluator = new PermissionEvaluator();
function valid(v: unknown, regex: RegExp): v is string {
  return typeof v === 'string' && v.trim() === v && regex.test(v);
}
function isCapability(v: unknown): v is string {
  return valid(v, capabilityPattern) && v.length <= 128;
}
function object(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}
function source(v: unknown): v is ConnectorSource {
  return typeof v === 'string' && CONNECTOR_SOURCES.some(s => s === v);
}
function parseRequest(input: unknown): RequestedAction | undefined {
  const r = object(input);
  if (!r || !source(r.source) || !valid(r.sourceInstance, scopedId)) return undefined;
  const keys = Object.keys(r);
  if (r.operation === 'reference.read' &&
      keys.length === 3 && keys.every(k => ['source','sourceInstance','operation'].includes(k))) {
    return { source: r.source, sourceInstance: r.sourceInstance, operation: r.operation };
  }
  if (r.operation === 'intent.submit' && isCapability(r.capability) &&
      keys.length === 4 && keys.every(k => ['source','sourceInstance','operation','capability'].includes(k))) {
    return { source: r.source, sourceInstance: r.sourceInstance, operation: r.operation, capability: r.capability };
  }
  return undefined;
}
function deny(status: Denied['status'], code: Denied['code']): Denied {
  // Stable codes only: no registry contents, tokens or SQL error details.
  return { ok: false, status, code };
}

export class RuntimeConnectorRegistry {
  private readonly now: () => number;
  constructor(private readonly deps: ConnectorRegistryDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** Admission is a preflight, NOT a durable execution token. A real command
   * must still go through canonical Runtime ingress, policy/approval/admission,
   * recheck current eligibility before dispatch and persist audit evidence.
   */
  async admit(principal: Principal | null, request: unknown): Promise<AdmissionResult> {
    if (this.deps.authMode !== 'required' || !principal) return deny(401, 'auth_required');
    const parsed = parseRequest(request);
    if (!parsed) return deny(400, 'invalid_connector_request');
    const tenantId = currentTenantId();
    const actorId = ActorId.safeParse(principal.actorId);
    if (!valid(tenantId, scopedId) || !valid(principal.principalId, identityId) ||
        !valid(principal.actorId, identityId) || !actorId.success ||
        (principal.kind !== 'service' && principal.kind !== 'agent-worker') ||
        !principalHasRole(principal, 'invoke') ||
        assertPrincipalTenantAccess(principal, tenantId, { requireTenant: true })) {
      return deny(403, 'connector_denied');
    }
    const scope: ConnectorScope = {
      tenantId, source: parsed.source, sourceInstance: parsed.sourceInstance,
      principalId: principal.principalId, actorId: actorId.data, principalKind: principal.kind,
    };
    try {
      const row = object(await this.deps.bindings.getActive(scope));
      if (!row || row.status !== 'active' ||
          Object.entries(scope).some(([k,v]) => row[k] !== v) ||
          typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 1 ||
          typeof row.expiresAt !== 'string' ||
          !Array.isArray(row.permissions) || row.permissions.length < 1 || row.permissions.length > 2 ||
          !row.permissions.every(p => CONNECTOR_ACTIONS.some(v => v === p)) ||
          new Set(row.permissions).size !== row.permissions.length ||
          !Array.isArray(row.capabilities) || row.capabilities.length > 64 ||
          !row.capabilities.every(isCapability) || new Set(row.capabilities).size !== row.capabilities.length ||
          row.permissions.includes('intent.submit') !== (row.capabilities.length > 0) ||
          !row.permissions.includes(parsed.operation)) return deny(403, 'connector_denied');
      if (parsed.operation === 'intent.submit' && !row.capabilities.includes(parsed.capability)) {
        return deny(403, 'connector_denied');
      }
      const expiry = Date.parse(row.expiresAt);
      if (!Number.isFinite(expiry) || !Number.isFinite(this.now()) || expiry <= this.now()) return deny(403, 'connector_denied');
      const actor = await this.deps.actors.get(actorId.data);
      if (!actor || actor.actorId !== scope.actorId ||
          (scope.principalKind === 'service' && actor.actorType !== 'service') ||
          (scope.principalKind === 'agent-worker' && actor.actorType !== 'agent')) {
        return deny(403, 'connector_denied');
      }
      if (actor.actorType === 'agent' &&
          (actor.tenantId !== tenantId || !registryAllowsExecution(actor))) return deny(403, 'connector_denied');
      // Existing Core permission evaluator owns allow/explicit-deny semantics.
      const ingressCapability = parsed.operation === 'reference.read' ? 'interop.reference.read' : 'interop.intent.submit';
      if (!evaluator.evaluateCapability(actor, capability(ingressCapability)).permitted ||
          (parsed.operation === 'intent.submit' &&
            !evaluator.evaluateCapability(actor, capability(parsed.capability)).permitted)) {
        return deny(403, 'connector_denied');
      }
      if (currentTenantId() !== tenantId || !Number.isFinite(this.now()) || expiry <= this.now()) return deny(403, 'connector_denied');
      return { ok: true, admission: {
        scope: Object.freeze({ ...scope }), operation: parsed.operation,
        ...(parsed.operation === 'intent.submit' ? { capability: parsed.capability } : {}),
        bindingVersion: row.version, expiresAt: row.expiresAt,
      } };
    } catch {
      return deny(503, 'connector_unavailable');
    }
  }

  /** Exact source-instance read only. Never exposes execution status, arbitrary
   * run history, payload, agent memory or reverse mappings to a connector.
   */
  async readReference(principal: Principal | null, sourceId: unknown, sourceInstance: unknown, externalRef: unknown): Promise<ReferenceResult> {
    if (!valid(externalRef, scopedId)) return deny(400, 'invalid_connector_request');
    const result = await this.admit(principal, {source:sourceId,sourceInstance,operation:'reference.read'});
    if (!result.ok) return result;
    const { scope, expiresAt } = result.admission;
    const key = { tenantId: scope.tenantId, source: scope.source, sourceInstance: scope.sourceInstance, externalRef };
    try {
      const link = object(await this.deps.links.get(key));
      if (currentTenantId() !== scope.tenantId || !Number.isFinite(this.now()) || Date.parse(expiresAt) <= this.now()) {
        return deny(403, 'connector_denied');
      }
      if (!link || Object.entries(key).some(([k,v]) => link[k] !== v)) return deny(404, 'reference_unavailable');
      const run = RunId.safeParse(link.runId);
      const execution = ExecutionId.safeParse(link.executionId);
      if (!run.success || !execution.success || !valid(run.data, scopedId) || !valid(execution.data, scopedId)) {
        return deny(404, 'reference_unavailable');
      }
      return { ok: true, reference: { externalRef, runId: run.data, executionId: execution.data } };
    } catch {
      return deny(503, 'connector_unavailable');
    }
  }
}
