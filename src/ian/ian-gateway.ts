/**
 * IAN's way to a model, mounted inside this Runtime.
 *
 *   GET  /v1/ian/models                                models connected for this tenant
 *   POST /v1/ian/ask     {modelId, system, messages}   one question, one answer
 *
 * It answers and does nothing else: no tools are offered, nothing is stored and
 * nothing is run. Work an answer suggests still has to be submitted by a person
 * through /v1/commands, with the policy and approvals that apply there. What a
 * model is shown is chosen by the caller, which already holds that data.
 * Addresses are held to the same local-only rule as the label's agents.
 */
import type { Principal } from '../auth/types.js';
import { askAgent, LabelAgentError, type ChatMessage, type LabelAgent } from '../label/label-agents.js';
import type { Logger } from '../logger.js';
import { currentTenantId } from '../tenant-context.js';

export interface IanResponse { status: number; body: unknown }
export const IAN_MAX_BODY_BYTES = 400_000;
const MAX_ASKING = 2, MAX_SYSTEM = 120_000, MAX_SAID = 20_000, MAX_TURNS = 20;
const error = (status: number, code: string, message: string): IanResponse => ({ status, body: { error: code, message } });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const words = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const only = (v: Record<string, unknown>, ...keys: string[]) => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

export function readAsk(body: unknown): { modelId: string; system: string; messages: ChatMessage[] } | null {
  if (!isObject(body) || !only(body, 'modelId', 'system', 'messages')) return null;
  const { modelId, system, messages } = body;
  if (typeof modelId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(modelId) || !words(system, MAX_SYSTEM)) return null;
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_TURNS) return null;
  // The caller's own instructions travel in `system`; a turn can't claim to be one.
  if (!messages.every((m) => isObject(m) && only(m, 'role', 'content') && (m.role === 'user' || m.role === 'assistant') && words(m.content, MAX_SAID))) return null;
  if ((messages.at(-1) as ChatMessage).role !== 'user') return null;
  return { modelId, system, messages: messages as ChatMessage[] };
}

export class IanGateway {
  private asking = 0;
  constructor(private readonly models: readonly LabelAgent[], private readonly ask: typeof askAgent = askAgent) {}

  async handle(method: string, url: string, principal: Principal | null, logger: Logger, readBody: () => Promise<unknown>): Promise<IanResponse> {
    const tenant = currentTenantId();
    // People only: an agent or service credential can't put questions to IAN.
    if (!principal || principal.kind !== 'operator' || !principal.roles.includes('invoke') || !tenant) return error(403, 'ian_forbidden', 'you do not have access to IAN');
    const connected = this.models.filter((m) => m.tenantIds.includes(tenant));
    const route = `${method} ${new URL(url, 'http://runtime.invalid').pathname}`;
    if (route === 'GET /v1/ian/models') return { status: 200, body: { models: connected.map(({ id, name, kind }) => ({ id, name, kind })) } };
    if (route !== 'POST /v1/ian/ask') return error(404, 'ian_route_not_found', 'no such IAN route');
    const asked = readAsk(await readBody());
    if (!asked) return error(400, 'ian_invalid', 'something in that request is not valid');
    const model = connected.find((m) => m.id === asked.modelId);
    if (!model) return error(404, 'agent_not_connected', 'that model is not connected');
    if (this.asking >= MAX_ASKING) return error(429, 'agent_busy', 'IAN is answering someone else; try again shortly');
    this.asking++;
    const started = Date.now();
    let outcome = 'answered';
    try {
      const answer = await this.ask(model, [{ role: 'system', content: asked.system }, ...asked.messages]);
      return { status: 200, body: { answer, model: { id: model.id, name: model.name, kind: model.kind } } };
    } catch (err) {
      outcome = err instanceof LabelAgentError ? err.reason : 'failed';
      return error(502, `agent_${outcome}`, `${model.name} did not give an answer`);
    } finally {
      this.asking--;
      // Who asked which model, never what was asked or answered.
      logger.info('ian_asked', { operation: route, principal_id: principal.principalId, tenant_id: tenant, model_id: model.id, outcome, latency_ms: Date.now() - started });
    }
  }
}
/** The whole prefix is reserved, so nothing under it falls through when it is off. */
export const isIanRoute = (path: string): boolean => path === '/v1/ian' || path.startsWith('/v1/ian/');
