/**
 * Tenant boundary (ADR-005: the tenant header is a filter, never authority).
 *
 * The gateway refuses a header outside the principal's tenants once, for every
 * route. What is left for handlers is a caller that names its own tenant but
 * another tenant's record id, on rows Data stores without a tenant (runs,
 * missions, outcomes, revenue sessions). Those checks apply as soon as a
 * deployment serves more than one tenant; with one there is nobody to separate,
 * and rows written before tenants were recorded stay reachable.
 */
import { isDeepStrictEqual } from 'node:util';
import type { Run } from '@aion/core';
import type { ControlPlane } from './control-plane.js';
import type { Principal } from './auth/types.js';

/**
 * True when tenants must be kept apart. Keycloak bindings live in Data, so the
 * number of tenants is unknown there and is treated as more than one.
 */
export function separatesTenants(cp: Pick<ControlPlane, 'auth'>): boolean {
  if (cp.auth.mode !== 'required') return false;
  if (cp.auth.provider === 'keycloak') return true;
  return new Set(cp.auth.apiKeys.flatMap((k) => k.principal.tenantIds)).size > 1;
}

/**
 * Tenant for work submitted by a human or system actor: the header, or the
 * principal's only tenant. Undefined when neither settles it.
 */
export function submitterTenant(
  principal: Principal | null,
  headerTenant: string | undefined,
): string | undefined {
  return headerTenant ?? (principal?.tenantIds.length === 1 ? principal.tenantIds[0] : undefined);
}

/** A run belongs to the tenant recorded on its execution. */
export async function ownsRun(
  cp: ControlPlane,
  tenantId: string | undefined,
  runId: string,
): Promise<boolean> {
  if (!separatesTenants(cp)) return true;
  if (!tenantId) return false;
  const execution = await cp.dataLayer.executions.getByRunId(runId as never);
  return execution?.tenantId === tenantId;
}

/** A repeated request id may replay its run only to the actor or tenant that made it. */
export async function mayReplay(
  cp: ControlPlane,
  tenantId: string | undefined,
  actorId: string,
  run: Run,
): Promise<boolean> {
  return run.actorId === actorId || (await ownsRun(cp, tenantId, run.runId));
}

/**
 * May this tenant attach work to the mission? Naming a mission is what grants
 * access to it, so a mission already used by someone else is off limits. One
 * nobody has run yet is free to start.
 */
export async function mayUseMission(
  cp: ControlPlane,
  tenantId: string | undefined,
  missionId: string,
): Promise<boolean> {
  if (!separatesTenants(cp)) return true;
  if (!(await cp.dataLayer.missions.get(missionId as never))) return true;
  if (tenantId) {
    const own = await cp.dataLayer.missions.listForTenant(tenantId);
    if (own.some((m) => m.missionId === missionId)) return true;
  }
  const used = await cp.dataLayer.pool.query('SELECT 1 FROM runs WHERE mission_id = $1 LIMIT 1', [
    missionId,
  ]);
  return used.rows.length === 0;
}

/** Launching work may define a new mission or workflow, not rewrite a stored one. */
export function rewrites<T>(cp: ControlPlane, stored: T | undefined, next: T): boolean {
  return separatesTenants(cp) && stored !== undefined && !isDeepStrictEqual(stored, next);
}
