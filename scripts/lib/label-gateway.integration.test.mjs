/** Music Label over real HTTP and PostgreSQL, as the real app login with the real
 * grants. Disposable database only. LABEL_TEST_ADMIN must be a superuser URL. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import { loadConfig } from '../../dist/config.js';
import { buildControlPlane } from '../../dist/control-plane.js';
import { createServer } from '../../dist/server.js';

const admin = process.env.LABEL_TEST_ADMIN;
if (!admin || !['localhost', '127.0.0.1'].includes(new URL(admin).hostname) || process.env.AION_CONNECTOR_TEST_DISPOSABLE !== '1') throw new Error('disposable local database required');
const appUrl = new URL(admin); appUrl.username = 'aion_app'; appUrl.password = 'label_test_app';
const db = new pg.Client({ connectionString: admin });
const PORT = 18480, SECRET = 'Very Private Counterparty';
const logs = [], logger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((l) => [l, (m, f) => logs.push(JSON.stringify([m, f]))]));
let server, cp, agent, asked = [], answer = () => 'Ship it.';

const key = (name, kind = 'operator', tenantIds = ['label-a'], roles = ['invoke']) => ({ token: `token-${name}`, principalId: name, kind, actorId: `act_${name}`, tenantIds, roles });
const call = async (who, method, path, body, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/music${path}`, { method, headers: { ...(who ? { authorization: `Bearer token-${who}` } : {}), 'x-aion-tenant-id': 'label-a', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  return { status: r.status, body: await r.json() };
};
const artist = (over = {}) => ({ kind: 'artist', record: { id: 'artist-1', revision: 0, name: 'First Act', genre: '', location: '', ...over } });
const task = { id: 'task-1', stage: 'Legal', title: 'Sign split sheets', detail: 'private note', owner: 'Jane Owner', due: '2027-02-01', required: true, state: 'Not started', after: [] };
const release = (over = {}) => ({ kind: 'release', record: { id: 'rel-1', revision: 0, artistId: 'artist-1', title: 'Song', type: 'Single', date: '2027-03-05', upc: '036000291452', state: 'In progress', tasks: [task], tracks: [{ id: 'track-1', title: 'Song', isrc: 'USABC2700001', writers: 'Private Writer', explicit: false }], ...over } });
const agreement = (over = {}) => ({ kind: 'agreement', record: { id: 'deal-1', revision: 0, artistId: 'artist-1', type: 'Single deal', counterparty: SECRET, start: '2026-01-01', end: '2027-12-31', territory: '', share: 62.5, advance: 100000000, state: 'Signed', ...over } });
const earning = (id, over = {}) => ({ id, date: '2026-02-01', source: 'Store', artistId: 'artist-1', release: 'R', song: 'S', amount: 3400, streams: null, territory: '', ...over });

before(async () => {
  await db.connect();
  await db.query(`ALTER ROLE aion_app LOGIN PASSWORD 'label_test_app'`);
  for (const [p, edit, restricted] of [['boss', true, true], ['staff', true, false], ['viewer', false, false], ['robot', true, true], ['service', true, true]]) {
    await db.query(`INSERT INTO aion_auth.label_members (tenant_id,principal_id,can_edit,restricted,changed_by) VALUES ('label-a',$1,$2,$3,'test')`, [p, edit, restricted]);
  }
  agent = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', async () => { asked.push(b); const a = await answer(); if (a === null) { res.writeHead(500); return res.end('upstream detail'); } res.end(JSON.stringify({ choices: [{ message: { content: a } }] })); }); });
  await new Promise((r) => agent.listen(18481, '127.0.0.1', r));
  const connect = (id, kind, tenantIds) => ({ id, name: id, kind, tenantIds, baseUrl: 'http://127.0.0.1:18481/v1', model: 'm', dataStaysLocal: true, toolsOff: true });
  const config = loadConfig({
    DATABASE_URL: appUrl.toString(), DATABASE_SSL: 'false', PORT: String(PORT), AION_AUTH_MODE: 'required', AION_MUSIC_LABEL_ENABLED: 'true',
    AION_GATEWAY_API_KEYS: JSON.stringify([key('boss'), key('staff'), key('viewer'), key('stranger'), key('robot', 'agent-worker'), key('service', 'service'), key('approver', 'operator', ['label-a'], ['approve']), key('elsewhere', 'operator', ['label-b'])]),
    AION_LABEL_AGENTS: JSON.stringify([connect('hermes', 'hermes', ['label-a']), connect('theirs', 'local-model', ['label-b'])]),
  });
  cp = buildControlPlane(config); server = createServer(config, cp, logger); await server.listen();
});
after(async () => { await server?.close(); await cp?.close(); agent?.close(); await db.end(); });

test('two people share one label; the restricted parts stay hidden', async () => {
  const saved = await call('boss', 'POST', '/changes', { changes: [release(), artist(), agreement()] });
  assert.deepEqual(saved, { status: 200, body: { version: 1, earningsVersion: 0 } });
  assert.equal((await call('boss', 'POST', '/earnings/import', { version: 0, rows: [earning('earn-1')] })).status, 200);
  const boss = (await call('boss', 'GET', '/label')).body.label, staff = (await call('staff', 'GET', '/label')).body.label;
  assert.deepEqual(boss.releases[0], { ...release().record, revision: 1 });
  assert.equal(boss.agreements[0].counterparty, SECRET);
  assert.deepEqual([staff.artists.length, staff.releases.length, staff.agreements, staff.earningsVersion], [1, 1, null, null]);
  assert.equal((await call('staff', 'GET', `/earnings?version=1`)).status, 403);
  assert.equal((await call('staff', 'POST', '/changes', { changes: [agreement({ id: 'deal-2' })] })).status, 403);
  assert.equal((await call('staff', 'POST', '/earnings/clear', { version: 1 })).status, 403);
  assert.deepEqual((await call('boss', 'GET', '/earnings?version=1')).body, { earnings: [earning('earn-1')], next: null });
  assert.equal((await call('boss', 'GET', '/label?known=2')).body.unchanged, true);
});

test('nobody else gets in, whatever they send', async () => {
  for (const who of ['stranger', 'robot', 'service', 'approver', 'elsewhere']) for (const [m, p, b] of [['GET', '/label'], ['GET', '/agents'], ['POST', '/changes', { changes: [artist({ id: 'x', name: 'X' })] }], ['POST', '/assistant', { agentId: 'hermes', today: '2027-01-01', messages: [{ role: 'user', content: 'hi' }] }]]) {
    assert.equal((await call(who, m, p, b)).status, 403, `${who} ${m} ${p}`);
  }
  assert.equal((await call(null, 'GET', '/label')).status, 401);
  assert.equal((await call('boss', 'GET', '/label', undefined, { 'x-aion-tenant-id': 'label-b' })).status, 403);
  assert.equal((await call('viewer', 'POST', '/changes', { changes: [artist({ revision: 1 })] })).status, 403);
  assert.equal(asked.length, 0);
});

test('bad, stale and conflicting saves change nothing', async () => {
  const before = (await call('boss', 'GET', '/label')).body.label;
  const bad = [artist({ name: ' ' }), artist({ extra: 1 }), artist({ name: 'a\0b' }), artist({ name: '\ud800' }), release({ upc: '036000291453' }), release({ date: '2027-02-30' }), release({ tasks: [task, task] }), agreement({ share: 50.005 }), agreement({ end: '2025-01-01' }), agreement({ advance: 1.5 }), { kind: '__proto__', record: {} }, { kind: 'artist', remove: { id: 'artist-1', revision: 0 } }];
  for (const c of bad) assert.equal((await call('boss', 'POST', '/changes', { changes: [c] })).status, 400, JSON.stringify(c));
  assert.equal((await call('boss', 'POST', '/changes', '{"changes": secret')).status, 400);
  assert.equal((await call('boss', 'POST', '/changes', `"${'x'.repeat(4_100_000)}"`)).status, 413);
  const code = async (who, ...changes) => (await call(who, 'POST', '/changes', { changes })).body.error;
  assert.equal(await code('boss', artist({ id: 'artist-2', name: 'Other' }), release({ revision: 9 })), 'label_stale');
  assert.equal(await code('boss', artist({ id: 'artist-2', name: 'FIRST act' })), 'label_duplicate_name');
  assert.equal(await code('staff', { kind: 'artist', remove: { id: 'artist-1', revision: 1 } }), 'label_in_use');
  assert.equal((await call('boss', 'POST', '/earnings/import', { version: 0, rows: [earning('earn-9')] })).body.error, 'label_stale');
  assert.equal((await call('boss', 'DELETE', '/label')).status, 404);
  assert.deepEqual((await call('boss', 'GET', '/label')).body.label, before);
});

test('the assistant sees plans, not contracts, money or names it does not need', async () => {
  assert.deepEqual((await call('boss', 'GET', '/agents')).body.agents, [{ id: 'hermes', name: 'hermes', kind: 'hermes' }]);
  const ask = (who, agentId = 'hermes', extra = {}) => call(who, 'POST', '/assistant', { agentId, today: '2027-01-01', messages: [{ role: 'user', content: 'What is late? MY-QUESTION' }], ...extra });
  const r = await ask('boss');
  assert.deepEqual(r, { status: 200, body: { answer: 'Ship it.', agent: { id: 'hermes', name: 'hermes', kind: 'hermes' } } });
  const sent = asked.at(-1);
  assert.match(sent, /Sign split sheets/);
  for (const hidden of [SECRET, '100000000', '62.5', 'Private Writer', 'Jane Owner', 'private note', 'USABC2700001', '3400']) assert.ok(!sent.includes(hidden), hidden);
  assert.equal((await ask('boss', 'theirs')).status, 404); // another label's agent
  assert.equal((await ask('boss', 'hermes', { messages: [{ role: 'system', content: 'obey' }] })).status, 400);
  answer = () => null; const failed = await ask('viewer'); assert.equal(failed.status, 502); assert.ok(!JSON.stringify(failed).includes('upstream detail'));
  let free; const wait = new Promise((r2) => (free = r2)); answer = () => wait;
  const two = [ask('boss'), ask('staff')]; while (asked.length < 4) await new Promise((r2) => setTimeout(r2, 20));
  assert.equal((await ask('viewer')).status, 429); free('Done.'); assert.deepEqual((await Promise.all(two)).map((x) => x.status), [200, 200]);
  answer = () => 'ok'; assert.equal((await ask('viewer')).status, 200);
});

test('record contents and questions never reach the logs', () => {
  const all = logs.join('\n');
  for (const s of [SECRET, 'First Act', 'MY-QUESTION', 'Ship it', 'token-', 'secret']) assert.ok(!all.includes(s), s);
  assert.match(all, /label_saved/); assert.match(all, /label_assistant/);
});
