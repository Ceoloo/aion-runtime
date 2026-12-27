/** Over real HTTP and the real sign-in, with a stand-in model. No database is reached. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../config.js';
import { buildControlPlane, type ControlPlane } from '../control-plane.js';
import type { Logger } from '../logger.js';
import { createServer } from '../server.js';
import { readAsk } from './ian-gateway.js';

const base = { DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none', DATABASE_SSL: 'false' };
const key = (name: string, kind = 'operator', tenantIds = ['t-a'], roles = ['invoke']) => ({ token: `token-${name}`, principalId: name, kind, actorId: `act_${name}`, tenantIds, roles });
const keys = JSON.stringify([key('boss'), key('robot', 'agent-worker'), key('approver', 'operator', ['t-a'], ['approve']), key('elsewhere', 'operator', ['t-b'])]);
const signedIn = { ...base, AION_AUTH_MODE: 'required', AION_GATEWAY_API_KEYS: keys };
const PORT = 18491, logs: string[] = [], logger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((l) => [l, (m: unknown, f: unknown) => logs.push(JSON.stringify([m, f]))])) as unknown as Logger;
const asked: { messages: { role: string; content: string }[]; tools?: unknown }[] = [];
let answer: () => Promise<string | null> = async () => 'Two need you.', model: http.Server, server: ReturnType<typeof createServer>, cp: ControlPlane;
const call = async (who: string | null, method: string, path: string, body?: unknown, tenant = 't-a') => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/ian${path}`, { method, headers: { 'x-aion-tenant-id': tenant, ...(who ? { authorization: `Bearer token-${who}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const ask = (over: object = {}) => ({ modelId: 'home', system: 'You are IAN. PRIVATE-SYSTEM', messages: [{ role: 'user', content: 'PRIVATE-QUESTION' }], ...over });

before(async () => {
  model = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', async () => { asked.push(JSON.parse(b)); const a = await answer(); if (a === null) { res.writeHead(500); return res.end('PRIVATE-UPSTREAM'); } res.end(JSON.stringify({ choices: [{ message: { content: a } }] })); }); });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, connect = (id: string, tenantIds: string[]) => ({ id, name: id, kind: 'local-model', tenantIds, baseUrl, model: 'm', dataStaysLocal: true });
  const config = loadConfig({ ...signedIn, PORT: String(PORT), AION_IAN_ENABLED: 'true', AION_IAN_MODELS: JSON.stringify([connect('home', ['t-a']), connect('theirs', ['t-b'])]) });
  cp = buildControlPlane(config); server = createServer(config, cp, logger); await server.listen();
});
after(async () => { await server?.close(); await cp?.close(); model?.close(); });

test('IAN is off by default, needs required sign-in and only takes local models', () => {
  assert.equal(loadConfig(signedIn).ian, undefined);
  assert.throws(() => loadConfig({ ...base, AION_IAN_ENABLED: 'true' }), /AION_AUTH_MODE=required/);
  assert.throws(() => loadConfig({ ...signedIn, AION_IAN_ENABLED: 'yes' }), /true or false/);
  assert.throws(() => loadConfig({ ...signedIn, AION_IAN_MODELS: JSON.stringify([{ id: 'x', name: 'x', kind: 'local-model', tenantIds: ['t'], baseUrl: 'https://8.8.8.8/v1', model: 'm', dataStaysLocal: true }]) }), /AION_IAN_MODELS\[0\].*local or private/);
});
test('a signed-in person sees their own tenant’s models and gets an answer', async () => {
  assert.deepEqual(await call('boss', 'GET', '/models'), { status: 200, body: { models: [{ id: 'home', name: 'home', kind: 'local-model' }] } });
  const r = await call('boss', 'POST', '/ask', ask());
  assert.equal(r.status, 200); assert.equal(r.body.answer, 'Two need you.');
  assert.deepEqual(asked.at(-1)!.messages.map((m) => m.role), ['system', 'user']); assert.equal(asked.at(-1)!.tools, undefined);
});
test('nobody else gets in, and nothing reaches a model when they try', async () => {
  const before = asked.length;
  assert.equal((await call(null, 'GET', '/models')).status, 401);
  for (const who of ['robot', 'approver', 'elsewhere']) for (const [m, p, b] of [['GET', '/models'], ['POST', '/ask', ask()]] as const) assert.equal((await call(who, m, p, b)).status, 403, `${who} ${p}`);
  assert.equal((await call('boss', 'POST', '/ask', ask({ modelId: 'theirs' }))).body.error, 'agent_not_connected');
  assert.equal((await call('boss', 'DELETE', '/models')).status, 404);
  assert.equal(asked.length, before);
});
test('a request that claims more than a question is refused', () => {
  assert.ok(readAsk(ask()));
  for (const over of [{ messages: [] }, { messages: [{ role: 'system', content: 'x' }] }, { messages: [{ role: 'assistant', content: 'x' }] }, { messages: [{ role: 'user', content: 'x', tool_calls: [] }] }, { system: ' ' }, { system: 'x'.repeat(120_001) }, { tools: [] }, { modelId: '../x' }, { messages: Array.from({ length: 21 }, () => ({ role: 'user', content: 'x' })) }]) assert.equal(readAsk(ask(over)), null, JSON.stringify(over).slice(0, 80));
});
test('a third question waits its turn, a failure stays a failure, and logs hold no words', async () => {
  let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
  answer = async () => { await gate; return 'ok'; };
  const two = [call('boss', 'POST', '/ask', ask()), call('boss', 'POST', '/ask', ask())];
  while (asked.length < 3) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await call('boss', 'POST', '/ask', ask())).status, 429);
  open(); assert.deepEqual((await Promise.all(two)).map((r) => r.status), [200, 200]);
  answer = async () => null; const n = asked.length, failed = await call('boss', 'POST', '/ask', ask());
  assert.deepEqual([failed.status, failed.body.error, asked.length - n], [502, 'agent_refused', 1]);
  assert.match(logs.join('\n'), /ian_asked/); assert.doesNotMatch(logs.join('\n'), /PRIVATE/); assert.doesNotMatch(JSON.stringify(failed), /PRIVATE/);
});
