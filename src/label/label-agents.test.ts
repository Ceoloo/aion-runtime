import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../config.js';
import { askAgent, isLocalAddress, parseLabelAgents, type LabelAgent } from './label-agents.js';

const entry = (over: object = {}) => ({ id: 'hermes', name: 'Hermes', kind: 'hermes', tenantIds: ['t'], baseUrl: 'http://127.0.0.1:8642/v1', model: 'hermes-agent', dataStaysLocal: true, toolsOff: true, ...over });
const parse = (over: object = {}, env: NodeJS.ProcessEnv = {}) => parseLabelAgents(JSON.stringify([entry(over)]), env);

test('only loopback and private addresses count as local', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.9', '100.101.1.1', '::1', 'fd7a:115c::1', '::ffff:10.0.0.1']) assert.equal(isLocalAddress(a), true, a);
  for (const a of ['8.8.8.8', '172.32.0.1', '169.254.169.254', '100.128.0.1', '100.100.100.200', '0.0.0.0', '2606:4700::1111', 'fe80::1', 'fd00:ec2::254', '::ffff:8.8.8.8', 'localhost', '']) assert.equal(isLocalAddress(a), false, a);
});

test('an agent is refused unless every statement and address is right', () => {
  assert.equal(parse()[0]!.id, 'hermes');
  assert.deepEqual(parseLabelAgents(undefined, {}), []);
  const bad: [object, RegExp][] = [
    [{ baseUrl: 'https://8.8.8.8/v1' }, /local or private/], [{ baseUrl: 'http://169.254.169.254/v1' }, /local or private/], [{ baseUrl: 'http://127.0.0.1/' }, /ending in/],
    [{ baseUrl: 'http://u:p@127.0.0.1/v1' }, /plain/], [{ baseUrl: 'file:///v1' }, /plain/], [{ dataStaysLocal: false }, /dataStaysLocal/], [{ toolsOff: undefined }, /toolsOff/],
    [{ kind: 'openai' }, /kind/], [{ apiKeyEnv: 'NOPE' }, /empty or not usable/], [{ apiKey: 'secret-value' }, /unknown setting/], [{ tenantIds: [] }, /tenant/],
  ];
  for (const [over, why] of bad) assert.throws(() => parse(over), (e: Error) => why.test(e.message) && !e.message.includes('secret-value'));
  assert.equal(parse({ kind: 'local-model', toolsOff: undefined }).length, 1);
  assert.equal(parse({ apiKeyEnv: 'HERMES_KEY' }, { HERMES_KEY: 'k' })[0]!.apiKey, 'k');
});

test('Music Label is off by default and needs required sign-in', () => {
  const env = { DATABASE_URL: 'postgresql://a@localhost/x' };
  assert.equal(loadConfig(env).musicLabel, undefined);
  assert.throws(() => loadConfig({ ...env, AION_MUSIC_LABEL_ENABLED: 'true' }), /AION_AUTH_MODE=required/);
  assert.throws(() => loadConfig({ ...env, AION_MUSIC_LABEL_ENABLED: 'yes' }), /true or false/);
});

test('one request, checked address, no redirect, no fallback', async () => {
  let reply: (req: http.IncomingMessage, res: http.ServerResponse) => void = () => {};
  const seen: { auth?: string; url?: string; body?: { stream: boolean; model: string; tools?: unknown } } = {}; let calls = 0;
  const server = http.createServer((req, res) => { calls++; let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { seen.auth = req.headers.authorization; seen.url = req.url; seen.body = JSON.parse(b); reply(req, res); }); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const agent: LabelAgent = { id: 'a', name: 'A', kind: 'openclaw', tenantIds: ['t'], baseUrl: `http://localhost:${port}/v1`, model: 'openclaw/label', apiKey: 'k' };
  const ask = (over: Partial<LabelAgent> = {}, ms = 2000) => askAgent({ ...agent, ...over }, [{ role: 'user', content: 'hi' }], ms);
  const answer = (content: unknown) => (_: unknown, res: http.ServerResponse) => res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  try {
    reply = answer('<think>hmm</think> Hello'); assert.equal(await ask(), 'Hello');
    assert.deepEqual([seen.auth, seen.url, seen.body!.stream, seen.body!.model, seen.body!.tools], ['Bearer k', '/v1/chat/completions', false, 'openclaw/label', undefined]);
    calls = 0;
    reply = (_, res) => { res.writeHead(307, { location: 'http://example.com/' }); res.end(); }; await assert.rejects(ask(), { reason: 'refused' });
    reply = answer(''); await assert.rejects(ask(), { reason: 'unusable' });
    reply = (_, res) => res.end('nope'); await assert.rejects(ask(), { reason: 'unusable' });
    reply = (_, res) => res.end('x'.repeat(1_100_000)); await assert.rejects(ask(), { reason: 'unusable' });
    reply = () => {}; await assert.rejects(ask({}, 100), { reason: 'timeout' });
    reply = (_, res) => { res.writeHead(200, { 'content-length': '50' }); res.write('{'); res.destroy(); }; await assert.rejects(ask({}, 1500), { reason: 'unreachable' });
    assert.equal(calls, 6); // never retried
    // A name that resolves to a public address is refused before anything is sent.
    await assert.rejects(ask({ baseUrl: 'http://one.one.one.one/v1' }), { reason: 'unreachable' });
    await assert.rejects(ask({ baseUrl: 'http://127.0.0.1:1/v1' }), { reason: 'unreachable' });
  } finally { server.closeAllConnections(); server.close(); }
});
