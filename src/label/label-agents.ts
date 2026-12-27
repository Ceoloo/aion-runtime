/**
 * The agents a label may ask: IAN, a local model, Hermes, OpenClaw or anything
 * else that answers OpenAI-style chat requests. An operator connects them in
 * Runtime's own configuration; nothing here is chosen by a browser.
 *
 * Label data is proprietary, so it only goes to AION-controlled machines
 * (ADR-016, ADR-018). Runtime enforces what it can see, the address: every
 * connection must land on a loopback or private address, checked on the address
 * actually dialled. It cannot see what an agent does next. The operator states
 * that (`dataStaysLocal`, `toolsOff`), and an agent without the statement is
 * refused at boot. There is no fallback from one agent to another.
 */
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export const LABEL_AGENT_KINDS = ['ian', 'local-model', 'hermes', 'openclaw', 'custom'] as const;
export type LabelAgentKind = (typeof LABEL_AGENT_KINDS)[number];
export interface LabelAgent {
  id: string; name: string; kind: LabelAgentKind; tenantIds: readonly string[];
  /** Ends in /v1. */
  baseUrl: string; model: string; apiKey?: string;
}
export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
export class LabelAgentError extends Error {
  constructor(readonly reason: 'unreachable' | 'refused' | 'unusable' | 'timeout') { super(`label agent ${reason}`); }
}

const allowed = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]] as const) allowed.addSubnet(net, bits, 'ipv4');
allowed.addAddress('::1', 'ipv6');
allowed.addSubnet('fc00::', 7, 'ipv6');
// Cloud instance metadata inside fc00::/7 and 100.64.0.0/10.
const denied = new BlockList();
denied.addAddress('fd00:ec2::254', 'ipv6');
denied.addAddress('100.100.100.200', 'ipv4');
export function isLocalAddress(address: string): boolean {
  const plain = address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  const family = isIP(plain);
  if (!family) return false;
  const type = family === 6 ? 'ipv6' : 'ipv4';
  return allowed.check(plain, type) && !denied.check(plain, type);
}
/** Resolves once and dials only what it checked. */
const localLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err, '', 0);
    if (!found.length || !found.every((a) => isLocalAddress(a.address))) return callback(new Error('address is not local'), '', 0);
    if (options.all) return (callback as (e: null, a: typeof found) => void)(null, found);
    callback(null, found[0]!.address, found[0]!.family);
  });
};

/** AION_LABEL_AGENTS, or AION_IAN_MODELS for IAN. Throws a message that names the entry, never its values. */
export function parseLabelAgents(raw: string | undefined, env: NodeJS.ProcessEnv, setting = 'AION_LABEL_AGENTS'): LabelAgent[] {
  if (!raw?.trim()) return [];
  let list: unknown;
  try { list = JSON.parse(raw); } catch { throw new Error(`${setting} must be valid JSON`); }
  if (!Array.isArray(list) || list.length > 20) throw new Error(`${setting} must be a list of at most 20 agents`);
  const known = ['id', 'name', 'kind', 'tenantIds', 'baseUrl', 'model', 'apiKeyEnv', 'dataStaysLocal', 'toolsOff'];
  const agents = list.map((entry: unknown, i): LabelAgent => {
    const fail = (why: string): never => { throw new Error(`${setting}[${i}] ${why}`); };
    const e = (entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : fail('must be an object')) as Record<string, unknown>;
    if (Object.keys(e).some((k) => !known.includes(k))) fail('has an unknown setting');
    if (typeof e.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(e.id)) fail('id must be lowercase letters, digits and dashes');
    if (typeof e.name !== 'string' || !e.name.trim() || e.name.length > 60) fail('name is required (60 characters at most)');
    if (!LABEL_AGENT_KINDS.includes(e.kind as LabelAgentKind)) fail(`kind must be one of ${LABEL_AGENT_KINDS.join(', ')}`);
    if (!Array.isArray(e.tenantIds) || !e.tenantIds.length || !e.tenantIds.every((t) => typeof t === 'string' && t)) fail('tenantIds must list at least one tenant');
    if (typeof e.model !== 'string' || !e.model || e.model.length > 200) fail('model is required');
    let url!: URL;
    try { url = new URL(e.baseUrl as string); } catch { fail('baseUrl must be a URL'); }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !/\/v1\/?$/.test(url.pathname)) fail('baseUrl must be a plain http(s) address ending in /v1');
    if (isIP(host) && !isLocalAddress(host)) fail('baseUrl must be a local or private address');
    if (e.dataStaysLocal !== true) fail('must state "dataStaysLocal": true. Private records may not reach a public model');
    if (e.kind !== 'local-model' && e.toolsOff !== true) fail('must state "toolsOff": true. An agent that can act may not read private records');
    let apiKey: string | undefined;
    if (e.apiKeyEnv !== undefined) {
      if (typeof e.apiKeyEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(e.apiKeyEnv)) fail('apiKeyEnv must name an environment variable');
      apiKey = env[e.apiKeyEnv as string]?.trim();
      if (!apiKey || /[^\x21-\x7e]/.test(apiKey)) fail('apiKeyEnv names a variable that is empty or not usable');
    }
    return {
      id: e.id as string, name: (e.name as string).trim(), kind: e.kind as LabelAgentKind, tenantIds: [...(e.tenantIds as string[])],
      baseUrl: url.href.replace(/\/$/, ''), model: e.model as string, ...(apiKey ? { apiKey } : {}),
    };
  });
  if (new Set(agents.map((a) => a.id)).size !== agents.length) throw new Error(`${setting} has two agents with the same id`);
  return agents;
}

const MAX_REPLY_BYTES = 1_000_000;
/** One question, one answer. No tools are offered, nothing is retried. */
export function askAgent(agent: LabelAgent, messages: readonly ChatMessage[], timeoutMs = 120_000): Promise<string> {
  const body = JSON.stringify({ model: agent.model, messages, stream: false });
  const url = new URL(`${agent.baseUrl}/chat/completions`);
  return new Promise((resolve, reject) => {
    const fail = (reason: LabelAgentError['reason']) => { clearTimeout(timer); req.destroy(); reject(new LabelAgentError(reason)); };
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST', lookup: localLookup, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...(agent.apiKey ? { authorization: `Bearer ${agent.apiKey}` } : {}) },
    }, (res) => {
      // Redirects are never followed: the next address would be unchecked.
      if (res.statusCode !== 200) return fail('refused');
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (c: Buffer) => { size += c.length; if (size > MAX_REPLY_BYTES) fail('unusable'); else chunks.push(c); });
      res.on('error', () => fail('unreachable'));
      res.on('end', () => {
        let content: unknown;
        try { content = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content; } catch { /* handled below */ }
        const text = typeof content === 'string' ? content.replace(/^\s*<think>[\s\S]*?<\/think>/, '').trim() : '';
        if (!text) return fail('unusable');
        clearTimeout(timer);
        resolve(text.slice(0, 20_000));
      });
    });
    const timer = setTimeout(() => fail('timeout'), timeoutMs);
    req.on('error', () => fail('unreachable'));
    req.end(body);
  });
}
