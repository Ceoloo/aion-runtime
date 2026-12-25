import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildControlPlane} from '../../dist/control-plane.js';
import {loadConfig} from '../../dist/config.js';
import {handleGatewayRequest} from '../../dist/gateway.js';
import {createServer} from '../../dist/server.js';
import {ASSISTANT_CONNECTION_PATH} from '../../dist/auth/assistant-connection.js';
import {createSyntheticAssistantGateway,proofEnv,subjectA,subjectB,tenantA,tenantB,
  principalA,principalB,gatewayRequest,tokenSha256} from '../fixtures/assistant-read-proof-fixture.mjs';
const realFetch=globalThis.fetch;let external=0;
globalThis.fetch=async()=>{external++;throw Error('no network');};
after(()=>{globalThis.fetch=realFetch;assert.equal(external,0);});
function deny(r,status=403){
  assert.equal(r.status,status);
  assert.equal(r.headers['cache-control'],'private, no-store');
  assert.equal(r.body.dispatch,'disabled');assert.equal(r.body.authority,'none');assert.equal(r.body.persistence,'none');
  assert.equal(r.body.identity,undefined);assert.equal(r.body.capabilities,undefined);
}

test('proof configuration exact socket-only local profile, normal boot and invalid profile refuse',()=>{
  const env=proofEnv(),config=loadConfig(env);
  assert.deepEqual(config.assistantReadProof,{enabled:true,principalIds:[principalA,principalB]});
  assert.throws(()=>buildControlPlane(config),/isolated local test harness/);
  assert.throws(()=>buildControlPlane(config,[{}],()=>{}),/isolated local test harness/);
  const {AION_ASSISTANT_READ_PROOF:flag,AION_ASSISTANT_READ_PROOF_PRINCIPAL_IDS:ids,...ordinary}=env;
  assert.throws(()=>loadConfig(ordinary),/proof identities require disposable profile/);
  const ordinaryConfig=loadConfig({...ordinary,AION_KEYCLOAK_ISSUER:'https://other-fixture.invalid/realms/local',
    AION_KEYCLOAK_AUDIENCE:'ordinary-fixture-runtime',AION_KEYCLOAK_ALLOWED_CLIENTS:'ordinary-fixture-console'});
  assert.equal(ordinaryConfig.assistantReadProof,undefined);
  assert.throws(()=>buildControlPlane(ordinaryConfig,[],()=>{}),/forbidden in normal Runtime/);
  for(const delta of [
    {AION_ENVIRONMENT:'staging'},{AION_ENVIRONMENT:'production',AION_ACK_FAKE_CRM:'1'},
    {DATABASE_URL:'postgresql://aion_app@127.0.0.1:5432/aion_assistant_test'},
    {DATABASE_URL:env.DATABASE_URL.replace('aion_assistant_test','aion_data')},
    {DATABASE_URL:env.DATABASE_URL+'&host=another'},{DATABASE_SSL:'true'},
    {DATABASE_URL:env.DATABASE_URL.replace('aion_app','postgres')},
    {AION_AUTH_PROVIDER:'api-key'},{AION_AUTH_MODE:'open'},
    {AION_KEYCLOAK_ISSUER:'https://real.invalid/realms/aion'},
    {AION_KEYCLOAK_ALLOWED_CLIENTS:'assistant-fixture-console,second'},
    {AION_KEYCLOAK_JWKS_TRANSPORT:'cloud-run-identity'},
    {AION_ASSISTANT_READ_PROOF_PRINCIPAL_IDS:'outside-fixture'},
    {AION_ASSISTANT_READ_PROOF_PRINCIPAL_IDS:principalA+','+principalA},
    {AION_ASSISTANT_READ_PROOF:'false'},
    {AION_CORS_ORIGINS:'https://fixture.invalid'},
    {AION_CONNECTOR_PRINCIPAL_IDS:'connector-fixture'},
    {GHL_BACKEND:'live'},{GHL_API_KEY:'fake-secret'},{TWENTY_API_KEY:'fake'},
    {RUN_SMOKE_ON_BOOT:'true'},{HARNESSROUTER_ENABLED:'true'},
    {HARNESSROUTER_BASE_URL:'https://fixture.invalid'},
    {MIGRATION_DATABASE_URL:'postgresql://not-used.invalid/aion'},
  ]) assert.throws(()=>loadConfig({...env,...delta}),JSON.stringify(delta));
  assert.throws(()=>buildControlPlane({...config,environment:'staging'},[],()=>{}),/isolated local test harness/);
});

test('actual Runtime gateway read-only profile denies every other endpoint before auth or body reads',async()=>{
  const f=createSyntheticAssistantGateway(),jwt=f.keys.issue(subjectA);
  for(const [method,url] of [
    ['POST','/v1/commands'],['POST','/v1/missions/run'],['POST','/v1/approvals/apr_fake/decision'],
    ['POST','/v1/rooms'],['GET','/v1/runs/run_fake'],['GET','/v1/services'],
    ['GET','/v1/executions'],['POST','/v1/outcomes'],['GET','/v1/actors'],
    ['GET','/v1/registry/agents'],['PUT','/v1/registry/agents'],['GET','/v1/connectors/forge/x/intents'],
    ['GET','/health/ready'],['GET','/'],['OPTIONS',ASSISTANT_CONNECTION_PATH],
    ['HEAD',ASSISTANT_CONNECTION_PATH],['POST',ASSISTANT_CONNECTION_PATH],
    ['GET',ASSISTANT_CONNECTION_PATH+'?smuggled=1'],['GET',ASSISTANT_CONNECTION_PATH+'/'],
    ['GET','/v1/assistant/connection%2fcommands'],
  ]) deny(await f.request(jwt,tenantA,{method,url}));
  assert.deepEqual(f.calls.binding,[]);assert.deepEqual(f.calls.actor,[]);assert.deepEqual(f.calls.catalog,[]);
  assert.deepEqual(f.calls.disallowed,[]);
});

test('normal Runtime namespace is disabled even with a valid proof bearer; no auth reads',async()=>{
  const f=createSyntheticAssistantGateway(),req=gatewayRequest(f.keys.issue(subjectA),tenantA);
  const cp=new Proxy({assistantReadProof:undefined},{get:(o,k)=>k in o?o[k]:(()=>{throw Error('unexpected ordinary gateway access')})()});
  deny(await handleGatewayRequest(req.method,req.url,req,cp,f.logger),404);
  assert.deepEqual(f.calls.binding,[]);
});

test('ordinary Runtime refuses reserved fixture identity coordinates and principal namespace',async()=>{
  const f=createSyntheticAssistantGateway(),req=gatewayRequest(f.keys.issue(subjectA),tenantA,{method:'POST',url:'/v1/commands'});
  deny(await handleGatewayRequest(req.method,req.url,req,{auth:f.config.auth},f.logger));
  assert.deepEqual(f.calls.binding,[]);
  // Existing ordinary API-key auth may authenticate a credential, but an
  // accidentally provisioned reserved fixture principal cannot invoke.
  const apiReq=gatewayRequest('synthetic-ordinary-api-key',tenantA,{method:'POST',url:'/v1/commands'});
  const ordinaryAuth={mode:'required',provider:'api-key',apiKeys:[{
    token:'synthetic-ordinary-api-key',principal:{principalId:principalA,actorId:f.records.alice.actorId,
      tenantIds:[tenantA],kind:'operator',roles:['invoke']},
  }]};
  deny(await handleGatewayRequest(apiReq.method,apiReq.url,apiReq,{auth:ordinaryAuth},f.logger));
  assert.deepEqual(f.calls.disallowed,[]);
});

test('actual gateway locally signed per-user tokens, distinct canonical tenants and actors, no raw grant projection',async()=>{
  const f=createSyntheticAssistantGateway();
  const a=await f.request(f.keys.issue(subjectA),tenantA), b=await f.request(f.keys.issue(subjectB),tenantB);
  assert.equal(a.status,200);assert.equal(b.status,200);
  assert.deepEqual(a.body.identity,{principalId:principalA,actorId:f.records.alice.actorId,tenantId:tenantA,kind:'operator'});
  assert.deepEqual(b.body.identity,{principalId:principalB,actorId:f.records.bob.actorId,tenantId:tenantB,kind:'operator'});
  assert.deepEqual(a.body.capabilities.map(x=>x.serviceKey),['fixture.read@1']);
  assert.deepEqual(b.body.capabilities.map(x=>x.serviceKey),['fixture.prepare@1']);
  assert.ok(f.calls.binding.every(x=>x.scope===undefined));
  assert.deepEqual(f.calls.catalog.map(x=>x.scope),[tenantA,tenantB]);
  assert.deepEqual(f.calls.disallowed,[]);
});

test('dedicated test credential allowlist and invoke-only role enforced even for verified human',async()=>{
  const f=createSyntheticAssistantGateway(),jwt=f.keys.issue(subjectA);
  f.bindings.set(subjectA,{...f.records.bindingA,roles:['invoke','approve']});
  deny(await f.request(jwt,tenantA));
  f.bindings.set(subjectA,{...f.records.bindingA,principalId:'fixture-assistant-read-unlisted'});
  deny(await f.request(jwt,tenantA));
  assert.equal(f.calls.catalog.length,0);
});

test('token/session witness swap, unauthorized tenant, expiry and revocation fail closed',async()=>{
  const f=createSyntheticAssistantGateway(),aToken=f.keys.issue(subjectA),bToken=f.keys.issue(subjectB);
  const a=await f.request(aToken,tenantA);assert.equal(a.status,200);
  // Fixture witness only; not a browser session or authenticating store.
  const witness={identity:a.body.identity,tokenSha256:tokenSha256(aToken)};
  deny(await f.request(aToken,tenantB));deny(await f.request(bToken,tenantA));
  const b=await f.request(bToken,tenantB);assert.equal(b.status,200);
  assert.notDeepEqual(b.body.identity,witness.identity);
  assert.notEqual(tokenSha256(bToken),witness.tokenSha256);
  // Valid signed token can repeat read, but cannot become another session.
  assert.deepEqual((await f.request(aToken,tenantA)).body.identity,witness.identity);
  deny(await f.request(f.keys.issue(subjectA,{claims:{exp:Math.floor(Date.now()/1000)-60}}),tenantA),401);
  f.bindings.set(subjectA,{...f.records.bindingA,status:'revoked'});
  deny(await f.request(aToken,tenantA),401);
  assert.equal(f.calls.disallowed.length,0);
});

test('actual server routing and response headers, loopback bind, health/CORS denied in proof; no sockets',async()=>{
  const f=createSyntheticAssistantGateway();
  let listener,listenArgs;
  const originalCreateServer=http.createServer;
  http.createServer=fn=>{
    listener=fn;
    return {
      listen(...args){listenArgs=args;args.at(-1)();},
      close(cb){cb();},
    };
  };
  try {
    const server=createServer(f.config,f.cp,f.logger);
    await server.listen();
    assert.deepEqual(listenArgs.slice(0,2),[f.config.port,'127.0.0.1']);
    const request=async req=>new Promise(resolve=>{
      let status,headers;
      listener(req,{writeHead(s,h){status=s;headers=h;},end(raw){resolve({status,headers,body:JSON.parse(raw)});}});
    });
    const jwt=f.keys.issue(subjectA);
    for(const opts of [
      {url:'/health/live'},{url:'/health/ready'},{url:'/'},{method:'OPTIONS',url:ASSISTANT_CONNECTION_PATH},
      {method:'POST',url:'/v1/commands?private-fixture-url'},
    ]) deny(await request(gatewayRequest(jwt,tenantA,opts)));
    const ok=await request(gatewayRequest(jwt,tenantA));
    assert.equal(ok.status,200);assert.equal(ok.headers['cache-control'],'private, no-store');
    assert.equal(ok.headers['access-control-allow-origin'],undefined);
    assert.equal(f.calls.disallowed.length,0);
    assert.ok(!JSON.stringify(f.logs).includes(jwt));
    assert.ok(!JSON.stringify(f.logs).includes('private-fixture-url'));
    await server.close();
    assert.throws(()=>createServer({...f.config,assistantReadProof:undefined},f.cp,f.logger),/matching isolated profile/);
  } finally {http.createServer=originalCreateServer;}
});

test('standalone disposable proof runner rejects inherited DB/PG targets before shared guard or tools',()=>{
  const script=fileURLToPath(new URL('../run-assistant-disposable-proof.sh',import.meta.url));
  // No tool is reachable through PATH. The early refusal must use builtins
  // only, and must never print an inherited value or attempt any connection.
  const hidden='fixture-private-not-a-real-credential';
  for(const delta of [
    {DATABASE_URL:hidden},{MIGRATION_DATABASE_URL:hidden},{PGHOST:hidden},
    {PGHOSTADDR:hidden},{PGDATABASE:hidden},{PGUSER:hidden},{PGPASSWORD:hidden},
    {PGSERVICE:hidden},{PGSERVICEFILE:hidden},{PGOPTIONS:hidden},{PGSSLCERT:hidden},
  ]){
    const r=spawnSync('/bin/bash',[script,'not-used-pg','not-used-node'],{
      env:{PATH:'/nonexistent',HOME:'/nonexistent',...delta},encoding:'utf8',timeout:5000,cwd:'/'
    });
    assert.equal(r.status,3,r.stderr);
    assert.equal(r.stdout,'');
    assert.equal(r.stderr,'[assistant-disposable-proof] REFUSING TO RUN: inherited database configuration is forbidden\n');
    assert.ok(!r.stderr.includes(hidden));
  }
});
test('standalone runner applies canonical fake proof guard before argument or tool validation',()=>{
  const script=fileURLToPath(new URL('../run-assistant-disposable-proof.sh',import.meta.url));
  const clean={PATH:process.env.PATH,HOME:process.env.HOME??'/tmp'};
  for(const delta of [{GHL_API_KEY:'fixture-not-real'},{AION_GHL_API_KEY:'fixture-not-real'},
    {GHL_LOCATION_ID:'fixture-not-real'},{GHL_API_BASE_URL:'https://invalid.invalid'},
    {GHL_BACKEND:'live'},{AION_ENVIRONMENT:'production'},{AION_PROOF_LIVE:'1'}]){
    const r=spawnSync('/bin/bash',[script],{env:{...clean,...delta},encoding:'utf8',timeout:10000,cwd:'/'});
    assert.equal(r.status,3,r.stderr);
    assert.match(r.stderr,/\[proof-guard\] REFUSING TO RUN/);
    assert.doesNotMatch(r.stderr,/usage:|fixture-not-real/);
  }
  const noArgs=spawnSync('/bin/bash',[script],{env:clean,encoding:'utf8',timeout:10000,cwd:'/'});
  assert.equal(noArgs.status,1,noArgs.stderr);
  assert.match(noArgs.stderr,/\[proof-guard\] ok: fake backend/);
  assert.match(noArgs.stderr,/usage:/);
});
