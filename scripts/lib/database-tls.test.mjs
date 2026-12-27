// Certificate verification for a managed database with its own private CA.
// A tiny server speaks just enough of the PostgreSQL protocol to do the real TLS
// handshake, so this exercises the real `pg` driver and the real entrypoints.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, databaseConnectionOptions } from '../../dist/config.js';

const NAME = 'example-project:aion-staging-pg'; // project:instance, never a hostname
const REACHED = 'handshake accepted';
let dir, server, port, plaintextAttempts = 0;
const pem = (f) => readFileSync(join(dir, f), 'utf8');

/** A private CA plus a server certificate whose only name is its common name. */
function issue(tag, commonName, san) {
  const o = (...a) => execFileSync('openssl', a, { cwd: dir, stdio: 'pipe' });
  o('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${tag} test CA`, '-keyout', `${tag}-ca.key`, '-out', `${tag}-ca.pem`);
  o('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', `/O=Test/CN=${commonName}`, '-keyout', `${tag}.key`, '-out', `${tag}.csr`);
  writeFileSync(join(dir, 'ext'), san ? `subjectAltName=${san}\n` : 'basicConstraints=CA:FALSE\n');
  o('x509', '-req', '-days', '2', '-in', `${tag}.csr`, '-CA', `${tag}-ca.pem`, '-CAkey', `${tag}-ca.key`, '-CAcreateserial', '-extfile', 'ext', '-out', `${tag}.pem`);
}

function listen(tag) {
  const secureContext = tls.createSecureContext({ key: pem(`${tag}.key`), cert: pem(`${tag}.pem`) });
  const refuse = (s) => {
    const body = Buffer.from(`SFATAL\0C28000\0M${REACHED}\0\0`);
    const head = Buffer.alloc(5); head.write('E'); head.writeInt32BE(body.length + 4, 1);
    s.end(Buffer.concat([head, body]));
  };
  return new Promise((done) => {
    const srv = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.once('data', (first) => {
        if (first.readInt32BE(4) !== 80877103) { plaintextAttempts += 1; refuse(sock); return; }
        sock.write('S');
        const s = new tls.TLSSocket(sock, { isServer: true, secureContext });
        s.on('error', () => {});
        s.once('data', () => refuse(s));
      });
    }).listen(0, '127.0.0.1', () => done(srv));
  });
}

before(async () => {
  // The image ships the grants next to the entrypoint; a plain build does not.
  mkdirSync('dist/sql', { recursive: true });
  copyFileSync('sql/grants.sql', 'dist/sql/grants.sql');
  dir = mkdtempSync(join(tmpdir(), 'aion-db-tls-'));
  issue('good', NAME);
  issue('other', NAME); // same name, different CA
  issue('dns', 'db.internal', 'DNS:db.internal');
  server = await listen('good');
  port = server.address().port;
});
after(() => { server?.close(); rmSync(dir, { recursive: true, force: true }); });

const url = (query = '', p = port) => `postgresql://app:s3cret-pw@127.0.0.1:${p}/aion_data${query}`;

/** What the migration job reports for these settings. */
function migrate(env, query, p) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['dist/migrate.js'], {
      env: { PATH: process.env.PATH, AION_ENVIRONMENT: 'staging', MIGRATION_DATABASE_URL: url(query, p), ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      assert.notEqual(code, 0); // this server never lets anyone log in
      assert.ok(!out.includes('s3cret-pw'), 'the database password must never be logged');
      done(out);
    });
  });
}

/** What the running service's own settings do, through the real driver. */
async function runtime(env, query, p) {
  const { default: pg } = await import('pg');
  const config = loadConfig({
    AION_ENVIRONMENT: 'staging', DATABASE_URL: url(query, p), AION_AUTH_MODE: 'required',
    AION_GATEWAY_API_KEYS: JSON.stringify([{ token: 't'.repeat(40), principalId: 'p', kind: 'operator', actorId: 'a', tenantIds: ['t'], roles: ['invoke'] }]),
    ...env,
  });
  const client = new pg.Client(databaseConnectionOptions(config));
  client.on('error', () => {});
  try { await client.connect(); return 'connected'; } catch (err) { return err.message; } finally { await client.end().catch(() => {}); }
}

for (const [who, attempt] of [['migrate', migrate], ['runtime', runtime]]) {
  test(`${who}: the provider CA and certificate name are accepted, with sslmode=require in the URL`, async () => {
    assert.match(await attempt({ DATABASE_SSL_CA: pem('good-ca.pem'), DATABASE_SSL_SERVER_NAME: NAME }, '?sslmode=require'), new RegExp(REACHED));
  });
  test(`${who}: two CAs are accepted during a rotation`, async () => {
    const both = `${pem('other-ca.pem')}\n${pem('good-ca.pem')}`;
    assert.match(await attempt({ DATABASE_SSL_CA: both, DATABASE_SSL_SERVER_NAME: NAME }, '?sslmode=require'), new RegExp(REACHED));
  });
  test(`${who}: without the CA the connection is still refused`, async () => {
    assert.doesNotMatch(await attempt({}, '?sslmode=require'), new RegExp(REACHED));
  });
  test(`${who}: a certificate from another CA is refused even with the right name`, async () => {
    const out = await attempt({ DATABASE_SSL_CA: pem('other-ca.pem'), DATABASE_SSL_SERVER_NAME: NAME }, '?sslmode=require');
    assert.doesNotMatch(out, new RegExp(REACHED));
    assert.match(out, /certificate/);
  });
  test(`${who}: the right CA with another instance's name is refused`, async () => {
    const out = await attempt({ DATABASE_SSL_CA: pem('good-ca.pem'), DATABASE_SSL_SERVER_NAME: 'example-project:other-pg' }, '?sslmode=require');
    assert.match(out, /does not belong to DATABASE_SSL_SERVER_NAME/);
  });
  test(`${who}: without a server name the normal hostname check still applies`, async () => {
    assert.match(await attempt({ DATABASE_SSL_CA: pem('good-ca.pem') }, '?sslmode=require'), /altnames|IP/);
  });
}

test('a DNS server name is checked against the certificate, not the address in the URL', async () => {
  const dns = await listen('dns');
  try {
    const ca = pem('dns-ca.pem');
    const p = dns.address().port;
    assert.match(await runtime({ DATABASE_SSL_CA: ca, DATABASE_SSL_SERVER_NAME: 'db.internal' }, '', p), new RegExp(REACHED));
    assert.doesNotMatch(await runtime({ DATABASE_SSL_CA: ca, DATABASE_SSL_SERVER_NAME: 'evil.internal' }, '', p), new RegExp(REACHED));
  } finally { dns.close(); }
});

test('with a CA set, a URL that asks for weaker or different TLS is refused before connecting', async () => {
  const before = plaintextAttempts;
  const env = { DATABASE_SSL_CA: pem('good-ca.pem'), DATABASE_SSL_SERVER_NAME: NAME };
  for (const q of ['?sslmode=disable', '?sslmode=no-verify', '?ssl=0', '?ssl=false', '?sslrootcert=/tmp/x.pem', '?sslnegotiation=direct',
    '?sslmode=require&sslmode=disable', '?application_name=x&ssl%6dode=disable']) {
    const out = await migrate(env, q);
    assert.match(out, /conflicts with DATABASE_SSL_CA/, q);
    await assert.rejects(runtime(env, q), /conflicts with DATABASE_SSL_CA/, q);
  }
  assert.equal(plaintextAttempts, before);
});

test('other URL parameters survive, and libpq compatibility cannot relax verification', async () => {
  const env = { DATABASE_SSL_CA: pem('other-ca.pem'), DATABASE_SSL_SERVER_NAME: NAME };
  assert.doesNotMatch(await runtime(env, '?uselibpqcompat=true&sslmode=require'), new RegExp(REACHED));
  const { databaseConnection } = await import('../../dist/database-tls.js');
  const tlsOn = { enabled: true, rejectUnauthorized: true, ca: 'x' };
  assert.equal(databaseConnection('postgresql://h/d?options=-c%20a%3Db&sslmode=require&connect_timeout=5', tlsOn).connectionString,
    'postgresql://h/d?options=-c%20a%3Db&connect_timeout=5');
  assert.equal(databaseConnection('postgresql://h/d?sslmode=require', tlsOn).connectionString, 'postgresql://h/d');
});

test('without a CA the URL and option are passed through exactly as before', async () => {
  const { databaseConnection } = await import('../../dist/database-tls.js');
  const u = 'postgresql://h/d?sslmode=disable';
  assert.deepEqual(databaseConnection(u, { enabled: true, rejectUnauthorized: true }), { connectionString: u, ssl: { rejectUnauthorized: true } });
  assert.deepEqual(databaseConnection(u, { enabled: false, rejectUnauthorized: true, ca: 'x' }), { connectionString: u, ssl: undefined });
});

test('a server name without a CA is a configuration error', async () => {
  assert.match(await migrate({ DATABASE_SSL_SERVER_NAME: NAME }, '?sslmode=require'), /requires DATABASE_SSL_CA/);
  await assert.rejects(runtime({ DATABASE_SSL_SERVER_NAME: NAME }, ''), /requires DATABASE_SSL_CA/);
});
