/** Actual PG16 + Data main migrations (0001-0020, 0022-0024)/grants + Runtime HTTP candidate,
 * fresh private Unix socket only. Default npm/CI never runs this file.
 * Local signed synthetic JWTs; no live IdP/provider or credential.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lstatSync,realpathSync,statSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createDataLayer} from '@aion/data';
import {buildControlPlane} from '../../dist/control-plane.js';
import {createServer} from '../../dist/server.js';
import {loadConfig} from '../../dist/config.js';
import {currentTenantId,runWithTenant} from '../../dist/tenant-context.js';
import {ASSISTANT_CONNECTION_PATH} from '../../dist/auth/assistant-connection.js';
import {ASSISTANT_FIXTURE_DATABASE} from '../../dist/auth/assistant-read-proof.js';
import {createFixtureKeys,fixtureRecords,proofEnv,socketUrl,subjectA,subjectB,tenantA,tenantB,principalA,principalB,issuer,clientId} from '../fixtures/assistant-read-proof-fixture.mjs';
const root=process.env.ASSISTANT_DISPOSABLE_ROOT;
assert.ok(process.env.ASSISTANT_TEST_ONLY==='1' && root && /^\/tmp\/aion-assistant-disposable\.[A-Za-z0-9]+$/.test(root),'disposable runner required');
assert.equal(realpathSync(root),root);assert.equal(statSync(root).mode&0o777,0o700);
assert.equal(realpathSync(join(root,'socket')),join(root,'socket'));
assert.ok(lstatSync(join(root,'socket','.s.PGSQL.5432')).isSocket());
const connect=(role,db)=>createDataLayer({connectionString:socketUrl(root,role,db),
  tenantContext:currentTenantId,ssl:false,connectionTimeoutMs:3000,statementTimeoutMs:8000});
async function verifyLocal(db,role,name){
  const q=await db.pool.query('SELECT current_user AS role,current_database() AS db,inet_server_addr() AS addr');
  assert.deepEqual(q.rows[0],{role,db:name,addr:null});
  if(role==='fixture_admin'){
    const identity=await db.pool.query("SELECT current_setting('data_directory') AS directory,current_setting('listen_addresses') AS listen");
    assert.deepEqual(identity.rows[0],{directory:join(root,'db'),listen:''});
  }
}
const records=fixtureRecords(),keys=createFixtureKeys();
const config=loadConfig(proofEnv(root));
// All HTTP transport except exact fixture loopback is refused. Local JWKS
// keys are explicitly injected; no IdP/JWKS/network request can occur.
const actualFetch=globalThis.fetch;
const origin='http://127.0.0.1:'+config.port;
let forbiddenFetches=0;
globalThis.fetch=async (input,init={})=>{
  const url=new URL(typeof input==='string'?input:input.url??input.href);
  if(url.origin!==origin || init.redirect!=='error'){forbiddenFetches++;throw Error('only fixture HTTP origin allowed');}
  return actualFetch(input,init);
};
const logger={debug(){},info(){},warn(){},error(){}};
test('actual disposable PostgreSQL + real Runtime HTTP read-only signed operator projection',async t=>{
  const bootstrap=connect('fixture_admin','postgres');
  let migrator,admin,cp,server;
  try{
    await verifyLocal(bootstrap,'fixture_admin','postgres');
    const existing=await bootstrap.pool.query("SELECT count(*)::int n FROM pg_database WHERE datname NOT IN ('postgres','template0','template1')");
    assert.equal(existing.rows[0].n,0);
    await bootstrap.pool.query('CREATE ROLE aion_app LOGIN NOSUPERUSER NOBYPASSRLS');
    await bootstrap.pool.query('CREATE ROLE aion_migrator LOGIN NOSUPERUSER NOBYPASSRLS');
    // Use exact canonical grants.sql (names aion_data), then rename the
    // fresh disposable DB to the restrictive profile's exact fixture name.
    // DB grants/ownership survive rename; no SQL migration/grant bytes edited.
    await bootstrap.pool.query('CREATE DATABASE aion_data OWNER aion_migrator');
    migrator=connect('aion_migrator','aion_data');await verifyLocal(migrator,'aion_migrator','aion_data');
    const migrated=await migrator.migrate();
    assert.equal(migrated.length,23);assert.ok(migrated.every(r=>r.status==='applied'));
    await migrator.pool.query(readFileSync(new URL('../../sql/grants.sql',import.meta.url),'utf8'));
    await migrator.close();migrator=undefined;
    await bootstrap.pool.query('ALTER DATABASE aion_data RENAME TO aion_assistant_test');
    admin=connect('fixture_admin',ASSISTANT_FIXTURE_DATABASE);
    await verifyLocal(admin,'fixture_admin',ASSISTANT_FIXTURE_DATABASE);
    await runWithTenant(tenantA,()=>admin.actors.save(records.alice));
    await runWithTenant(tenantB,()=>admin.actors.save(records.bob));
    for(const service of records.services) await runWithTenant(undefined,()=>admin.services.save(service));
    for(const b of [records.bindingA,records.bindingB]){
      await admin.pool.query(`INSERT INTO aion_auth.principal_bindings
        (issuer,subject,client_id,principal_id,actor_id,kind,tenant_ids,roles,status,expires_at,provisioned_by,changed_by)
        VALUES($1,$2,$3,$4,$5,'operator',$6,$7,'active',now()+interval '1 hour','fixture-admin','fixture-admin')`,
        [b.issuer,b.subject,b.clientId,b.principalId,b.actorId,b.tenantIds,b.roles]);
    }
    const boot=async()=>{
      cp=buildControlPlane(config,[],data=>keys.verifier(config.auth,data));
      server=createServer(config,cp,logger);await server.listen();
      await verifyLocal(cp.dataLayer,'aion_app',ASSISTANT_FIXTURE_DATABASE);
      const role=await cp.dataLayer.pool.query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user");
      assert.deepEqual(role.rows[0],{rolsuper:false,rolbypassrls:false});
      const acl=await cp.dataLayer.pool.query("SELECT has_table_privilege(current_user,'aion_auth.principal_bindings','INSERT,UPDATE,DELETE') AS canmutate");
      assert.equal(acl.rows[0].canmutate,false);
    };
    const stop=async()=>{if(server){await server.close();server=undefined;}if(cp){await cp.close();cp=undefined;}};
    await boot();
    const call=async(jwt,tenant,method='GET',path=ASSISTANT_CONNECTION_PATH)=>{
      const r=await fetch(origin+path,{method,headers:{connection:'close',authorization:'Bearer '+jwt,
        'x-aion-tenant-id':tenant,...(method==='POST'?{'content-type':'application/json'}:{})},
        ...(method==='POST'?{body:JSON.stringify({name:'not submitted',payload:{synthetic:true}})}:{}),redirect:'error'});
      return {status:r.status,cache:r.headers.get('cache-control'),body:await r.json()};
    };
    const count=async table=>(await admin.pool.query('SELECT count(*)::int n FROM '+table)).rows[0].n;
    const workCounts=()=>Promise.all(['runs','executions','approvals','events','external_side_effects',
      'interoperability_links','connector_intent_receipts'].map(count));
    const noWrites=async()=>assert.deepEqual(await workCounts(),[0,0,0,0,0,0,0]);
    const aToken=keys.issue(subjectA),bToken=keys.issue(subjectB);
    await t.test('actual app-role tenant/actor identity and filtered service hints, zero work',async()=>{
      assert.equal(await count('actors'),2);assert.equal(await count('services'),2);
      const a=await call(aToken,tenantA),b=await call(bToken,tenantB);
      assert.equal(a.status,200);assert.equal(b.status,200);
      assert.equal(a.cache,'private, no-store');assert.equal(b.cache,'private, no-store');
      assert.deepEqual(a.body.identity,{principalId:principalA,actorId:records.alice.actorId,tenantId:tenantA,kind:'operator'});
      assert.deepEqual(b.body.identity,{principalId:principalB,actorId:records.bob.actorId,tenantId:tenantB,kind:'operator'});
      assert.deepEqual(a.body.capabilities.map(s=>s.serviceKey),['fixture.read@1']);
      assert.deepEqual(b.body.capabilities.map(s=>s.serviceKey),['fixture.prepare@1']);
      await noWrites();
    });
    await t.test('all other HTTP routes including commands, approvals, health, CORS denied',async()=>{
      for(const [method,path] of [['POST','/v1/commands'],['POST','/v1/approvals/apr_fake/decision'],
        ['GET','/v1/services'],['GET','/v1/runs/run_fake'],['GET','/health/ready'],['OPTIONS',ASSISTANT_CONNECTION_PATH],
        ['GET',ASSISTANT_CONNECTION_PATH+'?spoof=true']]){
        const r=await call(aToken,tenantA,method,path);assert.equal(r.status,403);assert.equal(r.cache,'private, no-store');
      }
      await noWrites();
    });
    await t.test('same signed token cross-tenant and expired token denied; changed actor permission read fresh',async()=>{
      assert.equal((await call(aToken,tenantB)).status,403);
      assert.equal((await call(bToken,tenantA)).status,403);
      assert.equal((await call(keys.issue(subjectA,{claims:{exp:Math.floor(Date.now()/1000)-60}}),tenantA)).status,401);
      await runWithTenant(tenantA,()=>admin.actors.save({...records.alice,permissions:[]}));
      const fresh=await call(aToken,tenantA);assert.equal(fresh.status,200);assert.deepEqual(fresh.body.capabilities,[]);
      await noWrites();
    });
    await t.test('canonical binding revoke/expiry denies same bearers, including fresh Runtime objects',async()=>{
      await admin.pool.query("UPDATE aion_auth.principal_bindings SET status='revoked',version=version+1 WHERE issuer=$1 AND subject=$2 AND client_id=$3",[issuer,subjectA,clientId]);
      await admin.pool.query("UPDATE aion_auth.principal_bindings SET expires_at=now()-interval '1 second',version=version+1 WHERE issuer=$1 AND subject=$2 AND client_id=$3",[issuer,subjectB,clientId]);
      assert.equal((await call(aToken,tenantA)).status,401);assert.equal((await call(bToken,tenantB)).status,401);
      await stop();await boot(); // new Runtime objects/pools, not OS process kill
      assert.equal((await call(aToken,tenantA)).status,401);assert.equal((await call(bToken,tenantB)).status,401);
      await noWrites();
    });
    assert.equal(forbiddenFetches,0);await noWrites();
  } finally {
    if(server)await server.close();if(cp)await cp.close();if(admin)await admin.close();
    if(migrator)await migrator.close();await bootstrap.close();globalThis.fetch=actualFetch;
  }
});
