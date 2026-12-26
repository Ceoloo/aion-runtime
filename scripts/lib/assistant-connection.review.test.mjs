/** Actual Runtime/Sentinel signed JWT verification + Core permission
 * filtering on synthetic read repositories. No real network/DB/provider. */
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {capability,createHumanActor,createAgentActor,createServiceActor,createServiceDefinition,ToolId} from '@aion/core';
import {readAssistantConnection,ASSISTANT_CONNECTION_PATH} from '../../dist/auth/assistant-connection.js';
import {createKeycloakRuntimeVerifier} from '../../dist/auth/keycloak-gateway.js';
import {loadGatewayAuthConfig} from '../../dist/auth/config.js';
import {currentTenantId,runWithTenant} from '../../dist/tenant-context.js';

const originalFetch=globalThis.fetch;
let externalFetches=0;
globalThis.fetch=async()=>{externalFetches++;throw Error('unexpected real fetch');};
after(()=>{globalThis.fetch=originalFetch;assert.equal(externalFetches,0);});
const root='https://fixture-keycloak.invalid.run.app';
const issuer=root+'/realms/synthetic';
const certs=issuer+'/protocol/openid-connect/certs';
const audience='fixture-runtime', clientId='fixture-console', subject='fixture-subject';
const tenant='fixture-tenant', other='fixture-other';
const metaToken='fixture-header.fixture-payload.fixture-signature';
const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const {privateKey:badKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),kid:'fixture-key',alg:'RS256',use:'sig'};
const env={
  AION_AUTH_PROVIDER:'keycloak',AION_AUTH_MODE:'required',AION_KEYCLOAK_ISSUER:issuer,
  AION_KEYCLOAK_AUDIENCE:audience,AION_KEYCLOAK_ALLOWED_CLIENTS:clientId,
  AION_KEYCLOAK_JWKS_TRANSPORT:'cloud-run-identity',
};
const auth=loadGatewayAuthConfig(env,'local');
const token=(claims={},key=privateKey)=>{
  const now=Math.floor(Date.now()/1000);
  const enc=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const text=enc({alg:'RS256',kid:jwk.kid})+'.'+enc({
    iss:issuer,aud:audience,sub:subject,azp:clientId,typ:'Bearer',iat:now,exp:now+120,...claims,
  });
  return text+'.'+sign('RSA-SHA256',Buffer.from(text),key).toString('base64url');
};
const request=(jwt=token(),ten=tenant,opts={})=>{
  const headers={...(jwt?{authorization:'Bearer '+jwt}:{}),...(ten?{'x-aion-tenant-id':ten}:{}),...opts.headers};
  return {method:opts.method??'GET',url:opts.url??ASSISTANT_CONNECTION_PATH,
    headers,rawHeaders:opts.rawHeaders??Object.entries(headers).flat()};
};
const cap=x=>capability(x);
const service=(name,options={})=>createServiceDefinition({name,version:1,owner:'fixture-only',capability:cap(name),...options});
const sampleServices=[
  service('fixture.read',{riskLevel:'R0'}),
  service('fixture.prepare',{riskLevel:'R2',approvalRequired:true,description:'private-unreturned-description',
    metadata:{credential:'private-unreturned-marker'}}),
  service('fixture.forbidden'),
  service('fixture.missing'),
  service('fixture.extra',{requiredPermissions:[cap('fixture.requiredmissing')]}),
  service('fixture.tool',{tools:[ToolId.parse('tool_ungranted')]}),
  service('fixture.high',{riskLevel:'R3'}),
  service('fixture.inactive',{status:'inactive'}),
];
const human=createHumanActor({name:'Fixture Operator',permissions:[
  'fixture.read','fixture.prepare','fixture.forbidden','fixture.extra','fixture.tool','fixture.high','fixture.inactive',
].map(cap),forbiddenCapabilities:[cap('fixture.forbidden')],maxRiskLevel:'R2'});
const principal={principalId:'fixture-assistant-read-operator',actorId:human.actorId,kind:'operator',tenantIds:[tenant,other],roles:['invoke']};
function fixture(){
  let status='active', binding={...principal}, actor=human, services=sampleServices, onCatalog;
  const calls={binding:[],actor:[],catalog:[],transport:[]};
  const db={
    identityBindings:{getActive:async id=>{
      calls.binding.push({id,scope:currentTenantId()});
      assert.deepEqual(id,{issuer,subject,clientId});
      if(status==='outage')throw Error('PRIVATE BINDING ERROR');
      if(status!=='active')return undefined;
      return {...id,...binding,status};
    }},
    actors:{get:async id=>{
      calls.actor.push({id,scope:currentTenantId()});
      if(actor==='outage')throw Error('PRIVATE ACTOR ERROR');
      return actor?.actorId===id?actor:undefined;
    }},
    services:{list:async status=>{
      calls.catalog.push({status,scope:currentTenantId()});
      if(onCatalog) await onCatalog();
      if(services==='outage')throw Error('PRIVATE CATALOG ERROR');
      return services;
    }},
  };
  const fake=async (url,opts)=>{
    calls.transport.push({url,opts});
    if(url===certs){
      assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');
      assert.equal(new Headers(opts.headers).get('x-serverless-authorization'),'Bearer '+metaToken);
      assert.equal(new Headers(opts.headers).get('authorization'),null);
      return Response.json({keys:[jwk]});
    }
    const u=new URL(url);
    assert.equal(u.origin,'http://metadata.google.internal');
    assert.equal(u.pathname,'/computeMetadata/v1/instance/service-accounts/default/identity');
    assert.deepEqual([...u.searchParams],[['audience',root]]);
    assert.equal(opts.redirect,'error');
    return new Response(metaToken,{headers:{'Metadata-Flavor':'Google'}});
  };
  const keycloakVerifier=createKeycloakRuntimeVerifier(auth,db,fake);
  const deps={auth,keycloakVerifier,actors:db.actors,services:db.services,connectorRestrictedPrincipalIds:[],assistantReadProofPrincipalIds:[principal.principalId]};
  return {deps,calls,read:(req=request())=>readAssistantConnection(req,deps),
    status:s=>{status=s},binding:b=>{binding=b},actor:a=>{actor=a},
    services:s=>{services=s},onCatalog:cb=>{onCatalog=cb}};
}
function denied(response,status){
  assert.equal(response.status,status);
  assert.deepEqual(response.headers,{'cache-control':'private, no-store','x-content-type-options':'nosniff'});
  assert.equal(response.body.authority,'none');
  assert.equal(response.body.dispatch,'disabled');
  assert.equal(response.body.persistence,'none');
  assert.equal('identity' in response.body,false);
  assert.equal('capabilities' in response.body,false);
  assert.ok(!JSON.stringify(response.body).includes('PRIVATE'));
}

test('signed Keycloak access token + fresh durable binding human actor yields exact minimal read-only DTO',async()=>{
  const f=fixture();
  // JWT claims are not permissions or tenant/actor grants.
  const req=request(token({actorId:'spoof',tenantIds:['spoof'],realm_access:{roles:['admin']},permissions:['*']}));
  const before=Date.now();
  const result=await runWithTenant('unrelated-context',async()=>{
    const o=await f.read(req);
    assert.equal(currentTenantId(),'unrelated-context');
    return o;
  });
  const {checkedAt,...projection}=result.body;
  assert.equal(result.status,200);
  assert.deepEqual(result.headers,{'cache-control':'private, no-store','x-content-type-options':'nosniff'});
  assert.ok(Date.parse(checkedAt)>=before && Date.parse(checkedAt)<=Date.now());
  assert.deepEqual(projection,{
    schema:'aion.assistant.connection.v1',status:'verified-read-only',authentication:'keycloak',
    identity:{principalId:principal.principalId,actorId:human.actorId,tenantId:tenant,kind:'operator'},
    capabilities:[
      {serviceKey:'fixture.prepare@1',capability:'fixture.prepare',riskLevel:'R2',approvalRequired:true},
      {serviceKey:'fixture.read@1',capability:'fixture.read',riskLevel:'R0',approvalRequired:false},
    ],
    servicePolicy:'catalog-filtered-not-authorization',authority:'none',dispatch:'disabled',persistence:'none',
  });
  assert.equal(f.calls.binding.length,2);
  assert.ok(f.calls.binding.every(c=>c.scope===undefined));
  assert.deepEqual(f.calls.catalog,[{status:'active',scope:tenant}]);
  assert.deepEqual(f.calls.actor.map(c=>c.scope),[undefined,tenant,undefined,tenant]);
  // Both synthetic transport hops, no application credential exposed.
  assert.equal(f.calls.transport.length,2);
  assert.equal(JSON.stringify(result.body).includes('private-unreturned'),false);
  assert.equal(JSON.stringify(result.body).includes(req.headers.authorization),false);
});

test('open auth, API-key auth, absent verifier and configured legacy fallback cannot create identity',async()=>{
  for(const config of [
    {mode:'open',provider:'keycloak',apiKeys:[],keycloak:auth.keycloak},
    {mode:'required',provider:'api-key',apiKeys:[{token:'fixture-shared',principal}]},
    {...auth,apiKeys:[{token:'fixture-shared',principal}]},
  ]){
    const f=fixture();f.deps.auth=config;denied(await f.read(),503);
    assert.deepEqual(f.calls.catalog,[]);assert.deepEqual(f.calls.binding,[]);
  }
  const f=fixture();delete f.deps.keycloakVerifier;denied(await f.read(),503);
  assert.deepEqual(f.calls.binding,[]);
});

test('invalid signature, expired, wrong issuer/audience/client and ID token fail before any catalog read',async()=>{
  for(const jwt of [
    token({},badKey), token({exp:Math.floor(Date.now()/1000)-60}), token({iss:'https://other.invalid/realms/x'}),
    token({aud:'other'}), token({azp:'other'}),token({typ:'ID'}),'fixture-static-shared-token','',
  ]){
    const f=fixture();denied(await f.read(request(jwt)),401);
    assert.deepEqual(f.calls.catalog,[]);
    assert.deepEqual(f.calls.binding,[]);
  }
});

test('spoofed, missing, repeated tenant/authorization and identity headers fail closed before verification',async()=>{
  for(const ten of ['', ' fixture-tenant', 'fixture-tenant,fixture-other','bad/id']){
    const f=fixture();denied(await f.read(request(token(),ten)),403);
    assert.deepEqual(f.calls.binding,[]);assert.deepEqual(f.calls.catalog,[]);
  }
  for(const h of ['cookie','x-aion-actor-id','x-aion-principal-id','x-aion-role','x-user-id','x-tenant-id','transfer-encoding']){
    const f=fixture();denied(await f.read(request(token(),tenant,{headers:{[h]:'forged'}})),400);
    assert.deepEqual(f.calls.binding,[]);
  }
  for(const h of ['authorization','x-aion-tenant-id']){
    const f=fixture(),req=request();req.rawHeaders.push(h,req.headers[h]);
    denied(await f.read(req),h==='authorization'?401:403);assert.deepEqual(f.calls.binding,[]);
  }
  const mismatch=fixture(),req=request();
  req.rawHeaders[req.rawHeaders.indexOf('x-aion-tenant-id')+1]=other;
  denied(await mismatch.read(req),403);assert.deepEqual(mismatch.calls.binding,[]);
});

test('method, query, noncanonical URL and GET body framing unsupported, no body consumed',async()=>{
  for(const opts of [
    {method:'POST'},{url:ASSISTANT_CONNECTION_PATH+'?tenant=other'},{url:'/v1/services'},
  ]){
    const f=fixture();denied(await f.read(request(token(),tenant,opts)),404);
    assert.deepEqual(f.calls.binding,[]);
  }
  const f=fixture();denied(await f.read(request(token(),tenant,{headers:{'content-length':'1'}})),400);
  assert.deepEqual(f.calls.binding,[]);
  const raw=fixture(),rawReq=request();rawReq.rawHeaders.push('content-length','1');
  denied(await raw.read(rawReq),400);assert.deepEqual(raw.calls.binding,[]);
  const malformed=fixture(),malformedReq=request();malformedReq.rawHeaders.push('malformed');
  denied(await malformed.read(malformedReq),400);
});

test('foreign tenant, no invoke, connector-restricted, service and agent-worker cannot use operator projection',async()=>{
  const f=fixture();denied(await f.read(request(token(),'foreign-tenant')),403);assert.equal(f.calls.catalog.length,0);
  const noInvoke=fixture();noInvoke.binding({...principal,roles:['approve']});denied(await noInvoke.read(),403);
  const restricted=fixture();restricted.deps.connectorRestrictedPrincipalIds=[principal.principalId];denied(await restricted.read(),403);
  const serviceActor=createServiceActor({name:'fixture service'});
  const s=fixture();s.actor(serviceActor);s.binding({...principal,kind:'service',actorId:serviceActor.actorId,roles:['invoke']});
  denied(await s.read(),403);assert.deepEqual(s.calls.catalog,[]);
  const agent=createAgentActor({name:'fixture agent',purpose:'fixture',owner:'fixture',tenantId:tenant});
  const a=fixture();a.actor(agent);a.binding({...principal,kind:'agent-worker',actorId:agent.actorId,tenantIds:[tenant],roles:['invoke']});
  denied(await a.read(),403);assert.deepEqual(a.calls.catalog,[]);
});

test('revoked, missing, unavailable binding or unregistered/mismatched human actor deny; no registration',async()=>{
  for(const status of ['revoked','outage','disabled']){
    const f=fixture();f.status(status);denied(await f.read(),401);assert.deepEqual(f.calls.catalog,[]);
  }
  const f=fixture();f.actor(undefined);denied(await f.read(),401);
  const x=fixture();x.actor(createHumanActor({name:'different fixture'}));denied(await x.read(),401);
  const y=fixture();y.actor('outage');denied(await y.read(),401);
});

test('binding revoked or changed during catalog read is reauthenticated and denied',async()=>{
  const revoked=fixture();revoked.onCatalog(()=>revoked.status('revoked'));
  denied(await revoked.read(),401);assert.equal(revoked.calls.binding.length,2);
  const moved=fixture();moved.onCatalog(()=>moved.binding({...principal,principalId:'different-principal'}));
  denied(await moved.read(),403);
  const tenantChanged=fixture();tenantChanged.onCatalog(()=>tenantChanged.binding({...principal,tenantIds:[tenant]}));
  denied(await tenantChanged.read(),403);
});

test('fresh durable actor change after catalog read does not expose previously granted labels',async()=>{
  const f=fixture();f.onCatalog(()=>f.actor({...human,permissions:[]}));
  const result=await f.read();
  assert.equal(result.status,200);assert.deepEqual(result.body.capabilities,[]);
});

test('empty valid catalog is empty, malformed/duplicate/oversize/failing catalog unavailable and redacted',async()=>{
  const empty=fixture();empty.services([]);
  const result=await empty.read();assert.equal(result.status,200);assert.deepEqual(result.body.capabilities,[]);
  for(const entries of [[sampleServices[0],sampleServices[0]],[{bad:'object'}],Array(257).fill(sampleServices[0]),'outage']){
    const f=fixture();f.services(entries);denied(await f.read(),503);
  }
});

test('concurrent authorized tenants never inherit tenant context across requests; only requested tenant projected',async()=>{
  const f=fixture();
  const results=await Promise.all([f.read(request(token(),tenant)),f.read(request(token(),other))]);
  assert.deepEqual(results.map(r=>r.status),[200,200]);
  assert.deepEqual(results.map(r=>r.body.identity.tenantId),[tenant,other]);
  assert.deepEqual(f.calls.catalog.map(x=>x.scope).sort(),[other,tenant].sort());
  assert.equal(currentTenantId(),undefined);
});

test('same signed bearer replay cannot cross an unauthorized tenant or revive a revoked binding',async()=>{
  const f=fixture(),jwt=token();
  f.binding({...principal,tenantIds:[tenant]});
  const accepted=await f.read(request(jwt,tenant));
  assert.equal(accepted.status,200);
  denied(await f.read(request(jwt,other)),403);
  assert.equal(f.calls.catalog.length,1);
  f.status('revoked');
  denied(await f.read(request(jwt,tenant)),401);
  assert.equal(f.calls.catalog.length,1);
  // This is fresh scope/revocation enforcement, not proof-of-possession or
  // general token replay prevention: a valid bearer may repeat a read.
});

test('projection beyond UI transport capability bound fails whole response, never silently truncates',async()=>{
  const f=fixture();
  const names=Array.from({length:101},(_,i)=>'fixture.hint'+i);
  f.actor({...human,permissions:names.map(cap)});
  f.services(names.map(name=>service(name)));
  denied(await f.read(),503);
});
