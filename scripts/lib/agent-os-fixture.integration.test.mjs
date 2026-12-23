// Integration against the pinned Agent OS synthetic fixture. No production
// service, provider, model, external credentials, or canonical DB required.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { UhpHarnessProvider } from '../../dist/adapters/harness/uhp-harness-provider.js';

test('Runtime UHP adapter speaks to Agent OS fixture with durable duplicate protection', async () => {
  const source = process.env.AION_FIXTURE_SOURCE;
  assert.ok(source, 'explicit pinned fixture checkout path required');
  const { FixtureJournal, createFixtureServer } = await import(pathToFileURL(resolve(source, 'fixtures/uhp/fixture.mjs')).href);
  const dir = mkdtempSync(join(tmpdir(), 'aion-uhp-proof-'));
  const path = join(dir, 'fixture.db');
  const token = randomBytes(32).toString('hex');
  let journal, server;
  async function start() {
    journal = new FixtureJournal(path);
    server = createFixtureServer({ token, journal });
    await new Promise((res, rej) => {server.once('error', rej);server.listen(0,'127.0.0.1',res);});
    return new UhpHarnessProvider({baseUrl:'http://127.0.0.1:'+server.address().port+'/api/harness',apiKey:token});
  }
  async function stop() {
    if (server) {await new Promise(res=>server.close(res));server=undefined;}
    if (journal) {journal.close();journal=undefined;}
  }
  const request={harnessId:'aion-fixture',input:'aion.fixture.smoke.v1',riskLevel:'R0',idempotencyKey:'req_synthetic',budgetUnits:1};
  try {
    let provider=await start();
    assert.equal(await provider.supports('aion-fixture'),true);
    const first=await provider.run(request);
    assert.equal(first.status,'succeeded');
    assert.equal(first.output?.text,'AION synthetic fixture complete');
    assert.equal(first.usage?.units,0);
    assert.equal((await provider.run({...request,input:'not-synthetic'})).status,'failed');
    await stop();
    provider=await start();
    const duplicate=await provider.run(request);
    assert.equal(duplicate.status,'succeeded');
    assert.equal(duplicate.sessionId,first.sessionId);
    const conflict=await provider.run({...request,budgetUnits:2});
    assert.equal(conflict.status,'failed');
    assert.equal(conflict.error?.code,'idempotency_conflict');
  } finally {await stop();rmSync(dir,{recursive:true,force:true});}
});
