/** Disposable Assistant identity proof profile, not a production auth mode.
 * Fixed inert issuer/client/audience, private socket-only fixture database,
 * exact test principals. Normal index cannot enable even with flag: a test
 * harness must inject a local signed-fixture verifier into buildControlPlane.
 * Entire enabled HTTP/gateway surface is read-handshake-only.
 */
import type { RuntimeConfig } from '../config.js';
import type { GatewayAuthConfig } from './types.js';

export const ASSISTANT_FIXTURE_ISSUER = 'https://assistant-fixture.invalid/realms/disposable';
export const ASSISTANT_FIXTURE_AUDIENCE = 'assistant-fixture-runtime';
export const ASSISTANT_FIXTURE_CLIENT = 'assistant-fixture-console';
export const ASSISTANT_FIXTURE_DATABASE = 'aion_assistant_test';
// Separate explicit disposable-only fixture, sharing the one canonical
// database with Data's dedicated broker role. Never a production alias.
export const ASSISTANT_SHARED_FIXTURE_DATABASE = 'aion_operator_session_test';
export const ASSISTANT_SHARED_FIXTURE_PROFILE = 'shared-operator-session' as const;
export type AssistantProofDatabaseProfile = typeof ASSISTANT_SHARED_FIXTURE_PROFILE | undefined;
export const ASSISTANT_FIXTURE_PRINCIPAL = /^fixture-assistant-read-[a-z0-9-]{1,64}$/;
export interface AssistantReadProofProfile {
  enabled: true;
  principalIds: readonly string[];
  databaseProfile?: typeof ASSISTANT_SHARED_FIXTURE_PROFILE;
}
export function isAssistantRoute(path: string): boolean {
  return path === '/v1/assistant' || path.startsWith('/v1/assistant/');
}
export function validAssistantProofPrincipals(ids: unknown): ids is readonly string[] {
  return Array.isArray(ids) && ids.length>=1 && ids.length<=16 &&
    ids.every(id=>typeof id==='string' && ASSISTANT_FIXTURE_PRINCIPAL.test(id)) &&
    new Set(ids).size===ids.length;
}
export function validAssistantProofDatabaseProfile(value: unknown): value is AssistantProofDatabaseProfile {
  return value===undefined || value===ASSISTANT_SHARED_FIXTURE_PROFILE;
}
export function isAssistantProofDatabase(connectionString: string, profile?: AssistantProofDatabaseProfile): boolean {
  if (!validAssistantProofDatabaseProfile(profile)) return false;
  const name=profile===ASSISTANT_SHARED_FIXTURE_PROFILE?ASSISTANT_SHARED_FIXTURE_DATABASE:ASSISTANT_FIXTURE_DATABASE;
  const socket=profile===ASSISTANT_SHARED_FIXTURE_PROFILE
    ? /^\/tmp\/aion-operator-session\.[A-Za-z0-9]+\/socket$/
    : /^\/tmp\/aion-assistant-disposable\.[A-Za-z0-9]+\/socket$/;
  try {
    const db=new URL(connectionString);
    const params=[...db.searchParams];
    const host=params[0]?.[1] ?? '';
    const validTarget=['postgresql:','postgres:'].includes(db.protocol) &&
      db.hostname==='localhost' && db.port==='5432' && db.username==='aion_app' &&
      db.password==='' && db.pathname==='/'+name && !db.hash &&
      params.length===1 && params[0]?.[0]==='host' && socket.test(host);
    if (!validTarget) return false;
    if (profile!==ASSISTANT_SHARED_FIXTURE_PROFILE) return true;
    // Validate, never reconstruct or supply a DB endpoint. Require the raw
    // spelling to equal its URL serialization and the socket query to use
    // the one canonical encoding (including no trailing empty fragment).
    return connectionString===db.href &&
      connectionString.slice(connectionString.indexOf('?'))==='?host='+encodeURIComponent(host);
  } catch {return false;}
}
/** Reserve all fixture identity coordinates against ordinary Runtime use. */
export function includesAssistantProofCoordinates(auth: GatewayAuthConfig): boolean {
  return auth.keycloak?.issuer===ASSISTANT_FIXTURE_ISSUER ||
    auth.keycloak?.audience===ASSISTANT_FIXTURE_AUDIENCE ||
    auth.keycloak?.allowedClients.includes(ASSISTANT_FIXTURE_CLIENT)===true;
}
export function isAssistantProofAuth(auth: GatewayAuthConfig): boolean {
  return auth.mode==='required' && auth.provider==='keycloak' &&
    auth.apiKeys.length===0 && auth.keycloak?.issuer===ASSISTANT_FIXTURE_ISSUER &&
    auth.keycloak.audience===ASSISTANT_FIXTURE_AUDIENCE &&
    auth.keycloak.allowedClients.length===1 && auth.keycloak.allowedClients[0]===ASSISTANT_FIXTURE_CLIENT &&
    auth.keycloak.jwksTransport===undefined;
}
type ProfileConfig = Pick<RuntimeConfig, 'environment'|'databaseUrl'|'databaseSsl'|'auth'|'crmProvider'|
  'crmBackend'|'harnessRouter'|'runSmokeOnBoot'|'corsOrigins'|'connectorGateway'|'assistantReadProof'>;
export function isDisposableAssistantReadProof(config: ProfileConfig): boolean {
  return config.environment==='local' && config.databaseSsl===false &&
    config.assistantReadProof?.enabled===true && validAssistantProofPrincipals(config.assistantReadProof.principalIds) &&
    validAssistantProofDatabaseProfile(config.assistantReadProof.databaseProfile) &&
    isAssistantProofDatabase(config.databaseUrl, config.assistantReadProof.databaseProfile) &&
    (config.assistantReadProof.databaseProfile!==ASSISTANT_SHARED_FIXTURE_PROFILE || !hasSharedFixturePgOverride(process.env)) &&
    isAssistantProofAuth(config.auth) &&
    config.crmProvider==='ghl' && config.crmBackend.kind==='fake' &&
    config.crmBackend.source==='explicit' && !config.harnessRouter.enabled &&
    config.harnessRouter.baseUrl===undefined && config.harnessRouter.apiKey===undefined &&
    !config.runSmokeOnBoot && config.corsOrigins.length===0 && config.connectorGateway===undefined;
}
/** Reserve the shared fixture DB name and socket namespace in all ordinary
 * configurations, even DSN spellings accepted by node-postgres but not
 * admitted by the strict proof guard (libpq shorthand, omitted port, alternate
 * role, extra query, escaped identifiers, inherited PG fallback). Deliberately
 * conservative: never call pg-connection-string on arbitrary input here,
 * since that parser can read SSL certificate/key filenames. No raw values
 * logged. Decode valid ASCII percent escapes independently so malformed
 * escapes elsewhere cannot hide a reserved marker. */
export function hasReservedSharedFixtureTarget(connectionString: unknown, env: NodeJS.ProcessEnv): boolean {
  const markers=[ASSISTANT_SHARED_FIXTURE_DATABASE,'aion-operator-session.'];
  const reserved=(input: unknown): boolean=>{
    if (typeof input!=='string') return false;
    let value=input;
    // node-postgres normalizes an ASCII escape at most a small number of
    // times; every intermediate value is checked, including malformed DSNs.
    for (let i=0;i<5;i++) {
      const lower=value.toLowerCase();
      if (markers.some(m=>lower.includes(m))) return true;
      const decoded=value.replace(/%([0-9a-f]{2})/gi,(_,hex:string)=>String.fromCharCode(parseInt(hex,16)));
      if (decoded===value) break;
      value=decoded;
    }
    return false;
  };
  return reserved(connectionString) ||
    Object.keys(env).some(key=>/^PG[A-Z_]+$/.test(key) && reserved(env[key]));
}
/** Shared disposable fixture does not inherit any PostgreSQL transport,
 * role, password, or option override from process configuration. */
export function hasSharedFixturePgOverride(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some(key=>/^PG[A-Z_]+$/.test(key) && !!env[key]);
}
/** Config guard never prints credentials. No provider credentials/redirects,
 * migration credentials or alternate live flags even if "fake" selected.
 */
export function hasForbiddenAssistantProofEnv(env: NodeJS.ProcessEnv): boolean {
  const forbidden=['MIGRATION_DATABASE_URL','AION_PROOF_LIVE','AION_RUNTIME_URL','GHL_API_KEY',
    'AION_GHL_API_KEY','GHL_LOCATION_ID','AION_GHL_LOCATION_ID','GHL_API_BASE_URL',
    'AION_GHL_API_BASE_URL','TWENTY_API_KEY','TWENTY_API_BASE_URL','TWENTY_BACKEND',
    'TWENTY_API_KEY_B','HARNESSROUTER_API_KEY','HARNESSROUTER_BASE_URL','AION_ACK_FAKE_CRM'];
  return forbidden.some(k=>env[k]!==undefined && env[k]!=='');
}
