/**
 * Disposable-only Assistant identity/read projection.
 *
 * Uses the EXISTING Runtime/Sentinel auth and canonical Data repositories.
 * Mounted only in the whole-gateway disposable read-only proof profile. No
 * serving endpoint activation, session provider, token issuance, grant, approval,
 * execution adapter, provider, registration, conversation store or dispatch.
 * Any later mounting requires separate authenticated BFF/session, restricted
 * route/credential scope, no-cache transport and integration/security review.
 */
import type { IncomingMessage } from 'node:http';
import { Actor, ServiceDefinition, PermissionEvaluator, riskGreaterThan } from '@aion/core';
import type { DataLayer } from '@aion/data';
import type { KeycloakVerifier } from '@aion/sentinel';
import { authenticateGatewayRequest } from './keycloak-gateway.js';
import { assertPrincipalTenantAccess, principalHasRole } from './authenticate.js';
import type { GatewayAuthConfig, Principal } from './types.js';
import { currentTenantId, runWithTenant } from '../tenant-context.js';
import { validAssistantProofPrincipals } from './assistant-read-proof.js';

export const ASSISTANT_CONNECTION_PATH = '/v1/assistant/connection';
export interface AssistantConnectionView {
  schema: 'aion.assistant.connection.v1';
  status: 'verified-read-only';
  authentication: 'keycloak';
  identity: { principalId: string; actorId: string; tenantId: string; kind: 'operator' };
  checkedAt: string;
  capabilities: Array<{
    serviceKey: string; capability: string; riskLevel: 'R0' | 'R1' | 'R2' | 'R3';
    /** Catalog metadata hint only, NOT a runtime authorization decision. */
    approvalRequired: boolean;
  }>;
  servicePolicy: 'catalog-filtered-not-authorization';
  authority: 'none';
  dispatch: 'disabled';
  persistence: 'none';
}
type ConnectionError = {
  error: 'assistant_connection_unavailable' | 'operator_identity_required' |
    'operator_scope_denied' | 'invalid_assistant_request';
  authority: 'none'; dispatch: 'disabled'; persistence: 'none';
};
export interface AssistantConnectionResponse {
  status: 200 | 400 | 401 | 403 | 404 | 503;
  headers: { 'cache-control': 'private, no-store'; 'x-content-type-options': 'nosniff' };
  body: AssistantConnectionView | ConnectionError;
}
type Dependencies = {
  auth: GatewayAuthConfig;
  keycloakVerifier?: KeycloakVerifier;
  actors: Pick<DataLayer['actors'], 'get'>;
  services: Pick<DataLayer['services'], 'list'>;
  /** Existing connector isolation remains binding. No connector-only principal. */
  connectorRestrictedPrincipalIds: readonly string[];
  /** Dedicated disposable proof principal allowlist. */
  assistantReadProofPrincipalIds: readonly string[];
};
const headers = () => ({ 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } as const);
const deny = (status: Exclude<AssistantConnectionResponse['status'], 200>, error: ConnectionError['error']): AssistantConnectionResponse =>
  ({ status, headers: headers(), body: { error, authority:'none', dispatch:'disabled', persistence:'none' } });
const identityRequired = () => deny(401, 'operator_identity_required');
const scopeDenied = () => deny(403, 'operator_scope_denied');
const unavailable = () => deny(503, 'assistant_connection_unavailable');
const invalid = () => deny(400, 'invalid_assistant_request');
const safeTenant = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const maxCatalogRows = 256;
const maxCapabilityHints = 100;
const maxConnectionJsonBytes = 32768;
const maxPostIdentityProjectionMs = 5000;
const permission = new PermissionEvaluator();

/** Node may normalize/merge duplicate HTTP headers. Check exact raw headers
 * too, before any authentication or Data read. */
function exactHeader(req: IncomingMessage, name: string): string | undefined {
  if (!Array.isArray(req.rawHeaders) || req.rawHeaders.length % 2 !== 0) return undefined;
  const found: string[] = [];
  for (let i=0; i<req.rawHeaders.length; i+=2) {
    if (req.rawHeaders[i]?.toLowerCase() === name) {
      const value=req.rawHeaders[i+1];
      if (typeof value !== 'string') return undefined;
      found.push(value);
    }
  }
  const normalized=req.headers[name];
  return found.length === 1 && typeof normalized === 'string' && found[0] === normalized ? normalized : undefined;
}
function operatorFor(principal: Principal | null, tenantId: string, deps: Dependencies): principal is Principal {
  return principal !== null && principal.kind === 'operator' &&
    principalHasRole(principal,'invoke') && principal.roles.length===1 &&
    deps.assistantReadProofPrincipalIds.includes(principal.principalId) &&
    !deps.connectorRestrictedPrincipalIds.includes(principal.principalId) &&
    !assertPrincipalTenantAccess(principal,tenantId,{requireTenant:true});
}
function sameIdentity(before: Principal, after: Principal): boolean {
  return before.principalId === after.principalId && before.actorId === after.actorId &&
    before.kind === after.kind && before.tenantIds.length === after.tenantIds.length &&
    before.tenantIds.every(t=>after.tenantIds.includes(t)) &&
    before.roles.length===after.roles.length && before.roles.every(r=>after.roles.includes(r));
}

/** One GET-shaped isolated test seam. No URL parameters/actor/other identity
 * claims, no incoming prompt, and no body read. Auth comes only from the
 * Runtime's existing authenticating verifier. A separately verified browser
 * session must later bind this same principal/actor/tenant; this response
 * itself cannot be a transferable session or proof of authority.
 */
export async function readAssistantConnection(req: IncomingMessage, deps: Dependencies): Promise<AssistantConnectionResponse> {
  if (req.method !== 'GET' || req.url !== ASSISTANT_CONNECTION_PATH) return deny(404,'invalid_assistant_request');
  if (deps.auth.mode !== 'required' || deps.auth.provider !== 'keycloak' || !deps.auth.keycloak ||
      deps.auth.apiKeys.length!==0 || !deps.keycloakVerifier ||
      !Array.isArray(deps.connectorRestrictedPrincipalIds) ||
      !validAssistantProofPrincipals(deps.assistantReadProofPrincipalIds)) return unavailable();

  if (!Array.isArray(req.rawHeaders) || req.rawHeaders.length % 2 !== 0 ||
      req.rawHeaders.some(v=>typeof v!=='string')) return invalid();
  // No claimed principal, actor or role in headers. Tenant is only a filter
  // checked against verified canonical binding, not an identity grant.
  const disallowed=['cookie','x-aion-actor-id','x-aion-principal-id','x-aion-role','x-actor-id',
    'x-principal-id','x-role','x-user-id','x-tenant-id','transfer-encoding'];
  if (disallowed.some(h=>req.headers[h]!==undefined ||
      req.rawHeaders?.some((v,i)=>i%2===0 && v.toLowerCase()===h)) ||
      ((req.headers['content-length']!==undefined || req.rawHeaders.some((v,i)=>i%2===0 && v.toLowerCase()==='content-length')) &&
       exactHeader(req,'content-length')!=='0')) return invalid();
  if (!exactHeader(req,'authorization')) return identityRequired();
  const tenantId=exactHeader(req,'x-aion-tenant-id');
  if (!safeTenant(tenantId)) return scopeDenied();

  try {
    const authenticated=await runWithTenant(undefined,()=>authenticateGatewayRequest(req,deps.auth,deps.keycloakVerifier));
    if (!authenticated.ok || !authenticated.principal) return identityRequired();
    const principal=authenticated.principal;
    if (!operatorFor(principal,tenantId,deps)) return scopeDenied();
    return await runWithTenant(tenantId,async()=>{
      // Canonical registered human actor, not claimed/auto-registered actor.
      const first=Actor.safeParse(await deps.actors.get(principal.actorId as never));
      if (!first.success || first.data.actorType!=='human' || first.data.actorId!==principal.actorId) return scopeDenied();
      const raw=await deps.services.list('active');
      if (!Array.isArray(raw) || raw.length>maxCatalogRows || currentTenantId()!==tenantId) return unavailable();

      // Recheck current authenticated binding (no fallback/cache of principal)
      // since a catalog read may have taken time. JWKS cache is not a grant.
      const rechecked=await runWithTenant(undefined,()=>authenticateGatewayRequest(req,deps.auth,deps.keycloakVerifier));
      if (!rechecked.ok || !rechecked.principal) return identityRequired();
      if (!operatorFor(rechecked.principal,tenantId,deps) || !sameIdentity(principal,rechecked.principal)) return scopeDenied();
      // checkedAt is the last completed authentication/binding observation,
      // not an assertion that identity remains valid after this read.
      const checkedAt=new Date().toISOString();
      const checkedMonotonic=performance.now();
      // Fresh durable permissions for the projection. Still no execute policy,
      // budget, Compute admission, side effects or approval.
      const fresh=Actor.safeParse(await deps.actors.get(principal.actorId as never));
      if (!fresh.success || fresh.data.actorType!=='human' || fresh.data.actorId!==principal.actorId ||
          currentTenantId()!==tenantId) return scopeDenied();
      const actor=fresh.data;
      const capabilities: AssistantConnectionView['capabilities']=[];
      const seen=new Set<string>();
      for (const value of raw) {
        const parsed=ServiceDefinition.safeParse(value);
        if (!parsed.success) return unavailable();
        const svc=parsed.data;
        if (svc.serviceKey.length>128 || String(svc.capability).length>128 ||
            String(svc.name)+'@'+svc.version!==svc.serviceKey || seen.has(svc.serviceKey)) return unavailable();
        seen.add(svc.serviceKey);
        if (svc.status!=='active') continue;
        if (!permission.evaluateCapability(actor,svc.capability).permitted ||
            svc.requiredPermissions.some(c=>!permission.evaluateCapability(actor,c).permitted) ||
            svc.tools.some(tool=>!permission.evaluateTool(actor,tool).permitted) ||
            riskGreaterThan(svc.riskLevel,actor.maxRiskLevel)) continue;
        capabilities.push({serviceKey:svc.serviceKey,capability:svc.capability,
          riskLevel:svc.riskLevel,approvalRequired:svc.approvalRequired});
      }
      if (capabilities.length>maxCapabilityHints) return unavailable();
      capabilities.sort((a,b)=>a.serviceKey<b.serviceKey?-1:a.serviceKey>b.serviceKey?1:0);
      if (performance.now()-checkedMonotonic > maxPostIdentityProjectionMs) return unavailable();
      const body: AssistantConnectionView={
        schema:'aion.assistant.connection.v1',status:'verified-read-only',authentication:'keycloak',
        identity:{principalId:principal.principalId,actorId:actor.actorId,tenantId,kind:'operator'},
        checkedAt,capabilities,
        servicePolicy:'catalog-filtered-not-authorization',authority:'none',dispatch:'disabled',persistence:'none',
      };
      if (Buffer.byteLength(JSON.stringify(body),'utf8')>maxConnectionJsonBytes) return unavailable();
      return {status:200,headers:headers(),body};
    });
  } catch {
    // Never leak raw credentials, provider details, actor grants or DB errors.
    return unavailable();
  }
}
