/** Shared CRM records over real HTTP and PostgreSQL, as the real app login with the
 * real grants. Disposable database only. CRM_TEST_ADMIN must be a superuser URL. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { loadConfig } from '../../dist/config.js';
import { buildControlPlane } from '../../dist/control-plane.js';
import { createServer } from '../../dist/server.js';

const admin = process.env.CRM_TEST_ADMIN;
if (!admin || !['localhost', '127.0.0.1'].includes(new URL(admin).hostname) || process.env.AION_CONNECTOR_TEST_DISPOSABLE !== '1') throw new Error('disposable local database required');
const appUrl = new URL(admin); appUrl.username = 'aion_app'; appUrl.password = 'crm_test_app';
const db = new pg.Client({ connectionString: admin }), PORT = 18490, AT = '2027-01-04T15:00:00.000Z';
const logs = [], logger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((l) => [l, (m, f) => logs.push(JSON.stringify([m, f]))]));
let server, cp;
const key = (name, kind = 'operator', tenantIds = ['crm-a'], roles = ['invoke']) => ({ token: `token-${name}`, principalId: name, kind, actorId: `act_${name}`, tenantIds, roles });
const env = (over = {}) => ({ DATABASE_URL: appUrl.toString(), DATABASE_SSL: 'false', PORT: String(PORT), AION_AUTH_MODE: 'required', AION_CRM_RECORDS_ENABLED: 'true',
  AION_GATEWAY_API_KEYS: JSON.stringify([key('boss'), key('dana'), key('desk'), key('stranger'), key('robot', 'agent-worker'), key('service', 'service'), key('approver', 'operator', ['crm-a'], ['approve']), key('elsewhere', 'operator', ['crm-b'])]), ...over });
const call = async (who, method, path, body, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/crm${path}`, { method, headers: { ...(who ? { authorization: `Bearer token-${who}` } : {}), 'x-aion-tenant-id': 'crm-a', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  return { status: r.status, body: await r.json() };
};
const read = async (who, q = '') => (await call(who, 'GET', `/records${q}`)).body;
const save = async (who, ...changes) => call(who, 'POST', '/changes', { version: (await read('boss')).version, changes });
const rec = (kind, id, body, revision = 0) => ({ kind, id, revision, body });
const contact = (id, over = {}, revision = 0) => rec('contacts', id, { first: 'Priya', last: 'Secretname', email: 'private@example.com', phone: '', companyId: null, ownerId: null, tags: [], source: '', created: AT, optOut: [], fields: {}, ...over }, revision);
const booking = (id, over = {}) => rec('bookings', id, { calendarId: 'cal', contactId: null, title: 'Private visit', start: AT, end: '2027-01-04T16:00:00.000Z', memberIds: ['m-boss'], state: 'Confirmed', note: '', created: AT, ...over });
const member = (id, over = {}) => rec('members', id, { name: 'A', email: '', role: 'Member', zone: 'America/New_York', hours: [[], [{ from: 540, to: 1020 }], [], [], [], [], []], off: [], ...over });

before(async () => {
  await db.connect(); await db.query(`ALTER ROLE aion_app LOGIN PASSWORD 'crm_test_app'`);
  for (const [p, manage, deals, messages, scope] of [['boss', true, true, true, 'all'], ['dana', false, false, true, 'own'], ['desk', false, false, false, 'all'], ['robot', true, true, true, 'all'], ['service', true, true, true, 'all'], ['approver', true, true, true, 'all']]) {
    await db.query(`INSERT INTO aion_auth.crm_members (tenant_id,principal_id,member_id,can_edit,can_manage,sees_deals,sees_messages,scope,changed_by) VALUES ('crm-a',$1,$2,true,$3,$4,$5,$6,'test')`, [p, `m-${p}`, manage, deals, messages, scope]);
  }
  const config = loadConfig(env()); cp = buildControlPlane(config); server = createServer(config, cp, logger); await server.listen();
});
after(async () => { await server?.close(); await cp?.close(); await db.end(); });

test('one set of records, and each person sees their part', async () => {
  const saved = await save('boss', rec('settings', 'main', { business: 'Acme', signature: '', channel: 'SMS', reopen: true, assignOwner: true, lostReasons: ['Price'] }), rec('pipelines', 'p1', { name: 'Sales', stages: [{ id: 's1', name: 'New', chance: 10 }] }),
    contact('hers', { ownerId: 'm-dana' }), contact('other'), booking('b1', { contactId: 'other' }), rec('deals', 'd1', { name: 'Deal', contactId: 'hers', pipelineId: 'p1', stageId: 's1', value: 98765, state: 'Open', ownerId: null, close: '', created: AT, moved: AT, lostReason: '', fields: {} }),
    rec('threads', 't1', { contactId: 'hers', unread: false, starred: false, open: true, ownerId: null }), rec('messages', 'x1', { threadId: 't1', channel: 'SMS', way: 'In', text: 'PRIVATE-WORDS', subject: '', at: AT, by: null, state: 'Received' }));
  assert.deepEqual(saved, { status: 200, body: { version: 1 } });
  const kinds = async (who) => (await read(who)).rows.map((r) => `${r.kind}/${r.id}`).sort();
  assert.deepEqual(await kinds('dana'), ['contacts/hers', 'messages/x1', 'pipelines/p1', 'settings/main', 'threads/t1']);
  assert.deepEqual(await kinds('desk'), ['bookings/b1', 'contacts/hers', 'contacts/other', 'pipelines/p1', 'settings/main']);
  const dana = await read('dana'); assert.deepEqual(dana.access, { memberId: 'm-dana', edit: true, manage: false, deals: false, messages: true, all: false });
  assert.deepEqual(dana.busy, [{ id: 'b1', calendarId: 'cal', start: AT, end: '2027-01-04T16:00:00.000Z', memberIds: ['m-boss'] }]);
  assert.deepEqual((await read('boss', '?since=1')).rows, []); await save('boss', contact('other', { first: 'New' }, 1)); assert.deepEqual((await read('boss', '?since=1')).rows.map((r) => [r.id, r.revision]), [['other', 2]]);
});
test('nobody else gets in, whatever they send', async () => {
  for (const who of ['stranger', 'robot', 'service', 'approver', 'elsewhere']) { assert.equal((await call(who, 'GET', '/records')).status, 403, who); assert.equal((await call(who, 'POST', '/changes', { version: 2, changes: [contact('x')] })).status, 403, who); }
  assert.equal((await call(null, 'GET', '/records')).status, 401); assert.equal((await call('boss', 'GET', '/records', undefined, { 'x-aion-tenant-id': 'crm-b' })).status, 403);
  assert.equal((await save('dana', contact('x', { ownerId: 'm-boss' }))).body.error, 'crm_forbidden'); assert.equal((await save('dana', rec('rooms', 'r', { name: 'R' }), member('m-new'))).body.error, 'crm_forbidden'); assert.ok(!(await read('boss')).rows.some((r) => r.id === 'r'));
  assert.equal((await save('dana', member('m-dana'))).status, 200);
});
test('bad, stale and conflicting saves change nothing', async () => {
  const before = await read('boss');
  const bad = [contact('a b'), contact('x', { extra: 1 }), contact('x', { first: 'a\0b' }), contact('x', { first: '\ud800' }), contact('x', { created: 'soon' }), contact('x', { tags: [''] }), contact('x', { fields: { a: 1 } }), booking('x', { end: AT }), booking('x', { start: '2027-02-30T00:00:00.000Z' }), member('x', { zone: 'Mars/Base' }), member('x', { hours: [] }), member('x', { off: [{ from: '2027-02-30', to: '2027-03-01' }] }),
    rec('links', 'x', { name: 'L', url: 'javascript:alert(1)', tag: '' }), rec('pipelines', 'x', { name: 'P', stages: [] }), rec('settings', 'second', before.rows.find((r) => r.kind === 'settings').body), rec('__proto__', 'x', {}), rec('nothing', 'x', {}), { kind: 'contacts', id: 'other', revision: 0, remove: true }, { kind: 'settings', id: 'main', revision: 1, remove: true }];
  for (const c of bad) assert.equal((await save('boss', c)).status, 400, JSON.stringify(c));
  assert.equal((await save('boss', contact('x'), contact('x'))).status, 400); assert.equal((await call('boss', 'POST', '/changes', '{"changes": private')).status, 400); assert.equal((await call('boss', 'POST', '/changes', `"${'x'.repeat(4_100_000)}"`)).status, 413);
  for (const q of ['?since=-1', '?since=x', '?after=contacts/x', '?version=3&after=../x']) assert.equal((await call('boss', 'GET', `/records${q}`)).status, 400, q);
  assert.equal((await save('boss', contact('fine'), contact('other', {}, 9))).body.error, 'crm_stale'); assert.equal((await save('dana', { kind: 'contacts', id: 'hers', revision: 1, remove: true })).body.error, 'crm_in_use');
  assert.equal((await call('boss', 'POST', '/changes', { version: 0, changes: [booking('b2')] })).body.error, 'crm_stale'); assert.equal((await call('boss', 'DELETE', '/records')).status, 404);
  assert.deepEqual(await read('boss'), before);
});
test('record contents never reach the logs, and it is off unless turned on', () => {
  const all = logs.join('\n'); for (const s of ['Priya', 'Secretname', 'private@', 'PRIVATE-WORDS', 'Private visit', '98765', 'token-']) assert.ok(!all.includes(s), s); assert.match(all, /crm_saved/);
  assert.equal(loadConfig(env({ AION_CRM_RECORDS_ENABLED: undefined })).crmRecords, undefined); assert.throws(() => loadConfig(env({ AION_CRM_RECORDS_ENABLED: 'yes' })), /must be true or false/); assert.throws(() => loadConfig(env({ AION_AUTH_MODE: 'open' })), /AION_CRM_RECORDS_ENABLED|requires/);
});
