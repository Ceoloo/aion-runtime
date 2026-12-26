import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadConfig} from '../../dist/config.js';
import {buildControlPlane} from '../../dist/control-plane.js';
import {createServer} from '../../dist/server.js';
import {handleGatewayRequest} from '../../dist/gateway.js';
import {isAssistantProofDatabase,isDisposableAssistantReadProof,ASSISTANT_SHARED_FIXTURE_PROFILE,ASSISTANT_SHARED_FIXTURE_DATABASE} from '../../dist/auth/assistant-read-proof.js';
import {proofEnv,socketUrl,createSyntheticAssistantGateway,gatewayRequest,subjectA,tenantA} from '../fixtures/assistant-read-proof-fixture.mjs';
const root='/tmp/aion-operator-session.Ab12fixture';
const db=socketUrl(root,'aion_app',ASSISTANT_SHARED_FIXTURE_DATABASE);
const standalone=proofEnv(),shared={...standalone,DATABASE_URL:db,AION_ASSISTANT_READ_PROOF_DB_PROFILE:ASSISTANT_SHARED_FIXTURE_PROFILE};
test('explicit shared canonical fixture profile is separate from unchanged standalone profile',()=>{
  const before=loadConfig(standalone),after=loadConfig(shared);
  assert.equal(before.assistantReadProof.databaseProfile,undefined);
  assert.equal(after.assistantReadProof.databaseProfile,ASSISTANT_SHARED_FIXTURE_PROFILE);
  assert.equal(isDisposableAssistantReadProof(after),true);
  assert.equal(isAssistantProofDatabase(db),false);
  assert.equal(isAssistantProofDatabase(db,ASSISTANT_SHARED_FIXTURE_PROFILE),true);
  assert.equal(isAssistantProofDatabase(standalone.DATABASE_URL,ASSISTANT_SHARED_FIXTURE_PROFILE),false);
  for(const v of ['',true,'standalone','shared','alias','production',{},null]){
    assert.equal(isAssistantProofDatabase(db,v),false);
    assert.throws(()=>loadConfig({...shared,AION_ASSISTANT_READ_PROOF_DB_PROFILE:v}));
  }
});
test('explicit shared profile refuses standalone or mixed DB aliases, broker/admin role, TCP, credentials and malformed socket/query',()=>{
  for(const url of [
    standalone.DATABASE_URL,
    socketUrl(root,'aion_app','aion_assistant_test'),
    socketUrl('/tmp/aion-assistant-disposable.AB12cd34','aion_app',ASSISTANT_SHARED_FIXTURE_DATABASE),
    socketUrl(root,'aion_operator_broker',ASSISTANT_SHARED_FIXTURE_DATABASE),
    socketUrl(root,'fixture_admin',ASSISTANT_SHARED_FIXTURE_DATABASE),
    socketUrl(root,'aion_migrator',ASSISTANT_SHARED_FIXTURE_DATABASE),
    db.replace('localhost','127.0.0.1'), db.replace('5432','5433'), db.replace('aion_app@','aion_app:fake@'),
    db+'&host='+encodeURIComponent(root+'/socket'),db+'&options=-c',db+'#x',
    socketUrl('/tmp/other.AB12','aion_app',ASSISTANT_SHARED_FIXTURE_DATABASE),
    socketUrl('/tmp/aion-operator-session.Bad-root','aion_app',ASSISTANT_SHARED_FIXTURE_DATABASE),
  ]) assert.throws(()=>loadConfig({...shared,DATABASE_URL:url}),url);
  const {AION_ASSISTANT_READ_PROOF_DB_PROFILE:_,...missing}=shared;
  assert.throws(()=>loadConfig(missing));
});
test('normal or serving-mode activation, nonfixture issuer, providers and PG overrides remain refused before boot',()=>{
  for(const delta of [
    {AION_ASSISTANT_READ_PROOF:'false'},{AION_ASSISTANT_READ_PROOF:undefined},
    {AION_ENVIRONMENT:'staging'},{AION_ENVIRONMENT:'production'},
    {AION_AUTH_MODE:'open'},{AION_AUTH_PROVIDER:'api-key'},
    {AION_KEYCLOAK_ISSUER:'https://other.invalid/realms/test'},
    {AION_KEYCLOAK_ALLOWED_CLIENTS:'assistant-fixture-console,wrong'},
    {AION_KEYCLOAK_AUDIENCE:'other-runtime'},{AION_KEYCLOAK_JWKS_TRANSPORT:'cloud-run-identity'},
    {GHL_BACKEND:'live'},{GHL_API_KEY:'fixture-not-allowed'},{RUN_SMOKE_ON_BOOT:'true'},
    {HARNESSROUTER_ENABLED:'true'},{AION_CORS_ORIGINS:'https://example.invalid'},
    {MIGRATION_DATABASE_URL:db},{PGHOST:'fixture-override'},{PGUSER:'aion_operator_broker'},{PGPASSWORD:'fixture-override'},
  ]) assert.throws(()=>loadConfig({...shared,...delta}),JSON.stringify(delta));
  const {AION_ASSISTANT_READ_PROOF:_,AION_ASSISTANT_READ_PROOF_DB_PROFILE:__,AION_ASSISTANT_READ_PROOF_PRINCIPAL_IDS:___,...ordinary}=shared;
  assert.throws(()=>loadConfig({...ordinary,AION_KEYCLOAK_ISSUER:'https://other.invalid/realms/test',
    AION_KEYCLOAK_AUDIENCE:'ordinary-runtime',AION_KEYCLOAK_ALLOWED_CLIENTS:'ordinary-console'}));
  const config=loadConfig(shared);
  assert.throws(()=>buildControlPlane(config),/isolated local test harness/);
  assert.throws(()=>buildControlPlane(config,[{}],()=>{}),/isolated local test harness/);
});
test('combined gateway uses same exact read-only route and rejects any other endpoint or unknown profile',async()=>{
  const f=createSyntheticAssistantGateway(),cfg=loadConfig(shared);
  const cp={auth:f.config.auth,keycloakVerifier:f.cp.keycloakVerifier,dataLayer:f.cp.dataLayer,
    assistantReadProof:cfg.assistantReadProof,connectorRestrictedPrincipalIds:[]};
  const token=f.keys.issue(subjectA);
  for(const [method,path] of [['POST','/v1/commands'],['POST','/v1/approvals/x/decision'],['GET','/v1/services'],
    ['POST','/v1/connectors/forge/x/intents'],['GET','/health/ready'],['POST','/v1/assistant/connection']]){
    const req=gatewayRequest(token,tenantA,{method,url:path});
    const r=await handleGatewayRequest(method,path,req,cp,f.logger);
    assert.equal(r.status,403);assert.equal(r.body.dispatch,'disabled');
  }
  const req=gatewayRequest(token,tenantA);
  const valid=await handleGatewayRequest(req.method,req.url,req,cp,f.logger);assert.equal(valid.status,200);
  const malformed=await handleGatewayRequest(req.method,req.url,req,{...cp,assistantReadProof:{...cp.assistantReadProof,databaseProfile:'unknown'}},f.logger);
  assert.notEqual(malformed.status,200);assert.deepEqual(f.calls.disallowed,[]);
  assert.throws(()=>createServer(cfg,f.cp,f.logger),/matching isolated profile/);
});
test('ordinary modes cannot reach reserved same-target aliases, shorthand, encoded markers or inherited fallback',()=>{
  const {AION_ASSISTANT_READ_PROOF:_,AION_ASSISTANT_READ_PROOF_DB_PROFILE:__,AION_ASSISTANT_READ_PROOF_PRINCIPAL_IDS:___,...rest}=standalone;
  const ordinary={...rest,AION_KEYCLOAK_ISSUER:'https://ordinary.invalid/realms/test',
    AION_KEYCLOAK_AUDIENCE:'ordinary-runtime',AION_KEYCLOAK_ALLOWED_CLIENTS:'ordinary-console',
    DATABASE_URL:'postgresql://ordinary@localhost:5432/ordinary'};
  const config=loadConfig(ordinary);
  assert.equal(config.assistantReadProof,undefined);
  const aliases=[
    db,db.replace(':5432',''),db+'&application_name=review',
    db.replace('aion_operator_session_test','%61ion_operator_session_test'),
    db.replace('aion_app@','aion_operator_broker@'),
    root+'/socket aion_operator_session_test',
    'socket:'+root+'/socket?db=aion_operator_session_test',
    db.replace('aion_app@','other:bad%ZZ@').replace('aion_operator_session_test','%61ion_operator_session_test').replace('aion-operator-session','%61ion-operator-session'),
    'postgresql://ordinary@localhost/ordinary?host='+encodeURIComponent(root+'/socket'),
    'postgresql://ordinary@localhost/%2561ion_operator_session_test',
    'postgresql://ordinary@localhost:5432/aion_operator_session_test?application_name=review',
  ];
  for(const databaseUrl of aliases){
    assert.throws(()=>loadConfig({...ordinary,DATABASE_URL:databaseUrl}),/disposable profile/);
    assert.throws(()=>loadConfig({...ordinary,DATABASE_URL:databaseUrl,AION_ENVIRONMENT:'production'}));
    assert.throws(()=>buildControlPlane({...config,databaseUrl}),/requires isolated disposable profile/);
  }
  for(const delta of [{PGHOST:root+'/socket'},{PGDATABASE:'aion_operator_session_test'},{PGUSER:'%61ion_operator_session_test'}])
    assert.throws(()=>loadConfig({...ordinary,...delta}),/disposable profile/);
  const old=process.env.PGHOST;
  try{
    process.env.PGHOST=root+'/socket';
    assert.throws(()=>loadConfig(ordinary),/disposable profile/);
    assert.throws(()=>buildControlPlane(config),/requires isolated disposable profile/);
    assert.throws(()=>loadConfig(shared),/isolated disposable profile/);
  }finally{if(old===undefined)delete process.env.PGHOST;else process.env.PGHOST=old;}
  // Legitimate ordinary configured DB is unchanged; no boot attempted.
  assert.equal(loadConfig(ordinary).databaseUrl,ordinary.DATABASE_URL);
});
test('combined explicit guard accepts only canonical URL spelling, never normalized path/query aliases',()=>{
  const aliases=[db.replace('aion_operator_session_test','before/../aion_operator_session_test'),
    db.replace('aion_operator_session_test','%61ion_operator_session_test'),db.replace(':5432',''),
    db.replace('%2F','%2f'),db.replace('%2Ftmp%2F','/tmp/'),db+'%00',' '+db];
  for(const databaseUrl of aliases)assert.throws(()=>loadConfig({...shared,DATABASE_URL:databaseUrl}));
});

test('canonical shared DB validation preserves prior exact target policy across raw URL spelling mutations',()=>{
  // Frozen reference policy from the previously reviewed shared-profile guard.
  // Compare acceptance only: no parse of arbitrary provider options or DB access.
  function previousExactPolicy(value){
    try {
      const url=new URL(value),params=[...url.searchParams],host=params[0]?.[1]??'';
      return value===url.protocol+'//aion_app@localhost:5432/'+ASSISTANT_SHARED_FIXTURE_DATABASE+'?host='+encodeURIComponent(host)&&
        ['postgresql:','postgres:'].includes(url.protocol)&&url.hostname==='localhost'&&url.port==='5432'&&
        url.username==='aion_app'&&url.password===''&&url.pathname==='/'+ASSISTANT_SHARED_FIXTURE_DATABASE&&
        !url.hash&&params.length===1&&params[0]?.[0]==='host'&&
        /^\/tmp\/aion-operator-session\.[A-Za-z0-9]+\/socket$/.test(host);
    }catch{return false;}
  }
  const aliases=new Set([db,db.replace('postgresql:','postgres:'),db+'#',db+'?',db+'#extra',
    db.replace('localhost','LOCALHOST'),db.replace('postgresql:','POSTGRESQL:'),
    db.replace(':5432',':05432'),db.replace('aion_app@','aion_app:@')]);
  for(let i=0;i<db.length;i++){
    aliases.add(db.slice(0,i)+db.slice(i+1));
    for(const char of ['%','\t','\n','\r',' ','/','\\','#','@','?',':','0','A','%00','%20','%61','%2F','%2f','%252F']){
      aliases.add(db.slice(0,i)+char+db.slice(i));
      aliases.add(db.slice(0,i)+char+db.slice(i+1));
    }
  }
  assert.ok(aliases.size>4000);
  for(const candidate of aliases)assert.equal(isAssistantProofDatabase(candidate,ASSISTANT_SHARED_FIXTURE_PROFILE),previousExactPolicy(candidate),'raw spelling acceptance changed');
  assert.equal(isAssistantProofDatabase(db,ASSISTANT_SHARED_FIXTURE_PROFILE),true);
  assert.equal(isAssistantProofDatabase(db+'#',ASSISTANT_SHARED_FIXTURE_PROFILE),false);
});
