/** No network. Every new test supplies an in-memory fetch double; the
 * metadata/JWKS URLs are inert expected strings, never opened. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createCloudRunJwksFetch } from '../../dist/auth/cloud-run-jwks-fetch.js';
import { createKeycloakRuntimeVerifier, authenticateGatewayRequest } from '../../dist/auth/keycloak-gateway.js';
import { loadGatewayAuthConfig } from '../../dist/auth/config.js';
import { createKeycloakVerifier } from '@aion/sentinel';

const root = 'https://fixture-keycloak.invalid.run.app';
const issuer = root+'/realms/synthetic';
const certs = issuer+'/protocol/openid-connect/certs';
const audience = 'fixture-runtime';
const clientId = 'fixture-console';
const metaToken = 'fixture-header.fixture-payload.fixture-signature';
const env = {
  AION_AUTH_PROVIDER:'keycloak', AION_AUTH_MODE:'required',
  AION_KEYCLOAK_ISSUER:issuer, AION_KEYCLOAK_AUDIENCE:audience,
  AION_KEYCLOAK_ALLOWED_CLIENTS:clientId, AION_KEYCLOAK_JWKS_TRANSPORT:'cloud-run-identity',
};
const metadataResponse = (token=metaToken, marker='Google') => new Response(token, {
  status:200, headers: marker ? { 'Metadata-Flavor':marker } : {},
});
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength:2048 });
const jwk = { ...publicKey.export({format:'jwk'}), kid:'fixture-key', alg:'RS256', use:'sig' };
const jwksResponse = () => Response.json({keys:[jwk]});
function token(claims={}) {
  const now = Math.floor(Date.now()/1000);
  const enc = x=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const input = enc({alg:'RS256',kid:jwk.kid})+'.'+enc({
    iss:issuer, aud:audience, sub:'fixture-subject', azp:clientId,
    typ:'Bearer', iat:now, exp:now+120, ...claims,
  });
  return input+'.'+sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
}
function transport({meta=metadataResponse, keys=jwksResponse}={}) {
  const calls=[];
  const impl=async (url,opts)=>{
    calls.push({url,opts});
    if (url===certs) {
      assert.equal(opts.redirect,'error');
      assert.equal(opts.method,'GET');
      assert.equal(new Headers(opts.headers).get('x-serverless-authorization'),'Bearer '+metaToken);
      assert.equal(new Headers(opts.headers).get('authorization'),null);
      assert.equal(new Headers(opts.headers).get('metadata-flavor'),null);
      return keys();
    }
    const u = new URL(url);
    assert.equal(u.origin,'http://metadata.google.internal');
    assert.equal(u.pathname,'/computeMetadata/v1/instance/service-accounts/default/identity');
    assert.deepEqual([...u.searchParams],[['audience',root]]);
    assert.equal(opts.redirect,'error');
    assert.deepEqual([...new Headers(opts.headers)],[['metadata-flavor','Google']]);
    return meta();
  };
  return {impl,calls};
}
function runtime(fake){
  const auth=loadGatewayAuthConfig(env,'staging');
  let status='active',lookups=0;
  const principal={principalId:'fixture-principal',actorId:'fixture-actor',kind:'operator',
    tenantIds:['fixture-tenant'],roles:['invoke']};
  const db={
    identityBindings:{getActive:async id=>{
      lookups++;
      assert.deepEqual(id,{issuer,subject:'fixture-subject',clientId});
      return {...id,...principal,status};
    }},
    actors:{get:async id=>({actorId:id,actorType:'human'})},
  };
  const verifier=createKeycloakRuntimeVerifier(auth,db,fake.impl);
  const request=(jwt)=>authenticateGatewayRequest({headers:{authorization:'Bearer '+jwt}},auth,verifier);
  return {request,principal, revoke:()=>{status='revoked'},lookups:()=>lookups};
}

test('mode is explicit, backwards compatible, and cannot activate on api-key mode',()=>{
  assert.equal(loadGatewayAuthConfig(env,'staging').keycloak.jwksTransport,'cloud-run-identity');
  const {AION_KEYCLOAK_JWKS_TRANSPORT:ignored,...ordinary}=env;
  assert.equal(loadGatewayAuthConfig(ordinary,'staging').keycloak.jwksTransport,undefined);
  assert.throws(()=>loadGatewayAuthConfig({...env,AION_KEYCLOAK_JWKS_TRANSPORT:'unknown'},'staging'));
  assert.throws(()=>loadGatewayAuthConfig({...env,AION_AUTH_PROVIDER:'api-key'},'staging'),/requires Keycloak/);
  assert.throws(()=>loadGatewayAuthConfig({...env,AION_AUTH_MODE:'open'},'local'));
});

test('only exact managed HTTPS realm admitted as configured issuer',()=>{
  for(const x of ['http://fixture.invalid.run.app/realms/x',
    'https://fixture.invalid.run.app:8443/realms/x',
    'https://fixture.invalid.run.app.other.invalid/realms/x',
    'https://fixture.invalid.run.app/realms/x?custom=1',
    'https://user@fixture.invalid.run.app/realms/x',
    'https://fixture.invalid.run.app/realms/x/',
    'https://fixture.invalid.run.app/auth/realms/x']){
    assert.throws(()=>createCloudRunJwksFetch(x,async()=>assert.fail('unexpected fetch')));
  }
});

test('wrong URL, method, or body fails before either transport call; aborted request also sends nothing', async()=>{
  const f=transport(), fetch=createCloudRunJwksFetch(issuer,f.impl);
  await assert.rejects(fetch(root+'/admin',{method:'GET'}));
  await assert.rejects(fetch(certs+'?surprise=1',{method:'GET'}));
  await assert.rejects(fetch(certs,{method:'POST'}));
  await assert.rejects(fetch(certs,{method:'GET',body:'synthetic'}));
  const controller=new AbortController(); controller.abort();
  await assert.rejects(fetch(certs,{method:'GET',signal:controller.signal}));
  assert.equal(f.calls.length,0);
});

test('transport uses fixed service audience and IAM header, never forwards user or cookie headers', async()=>{
  const f=transport(),fetch=createCloudRunJwksFetch(issuer,f.impl);
  await fetch(certs,{method:'GET',headers:{Authorization:'fixture-user-secret',Cookie:'fixture-cookie'}});
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].opts.headers.Cookie,undefined);
  assert.equal(f.calls[0].opts.signal,f.calls[1].opts.signal);
});

for(const [name,meta] of [
  ['metadata refused',()=>new Response('synthetic denial',{status:403})],
  ['metadata redirect',()=>new Response('',{status:302,headers:{location:'https://never-contact.invalid'}})],
  ['metadata marker missing',()=>metadataResponse(metaToken,'')],
  ['metadata wrong credential shape',()=>metadataResponse('not-a-jwt')],
  ['metadata timeout',()=>{throw new Error('fixture upstream failure');}],
]){
  test(name+' prevents all JWKS requests and redacts errors',async()=>{
    const f=transport({meta}),fetch=createCloudRunJwksFetch(issuer,f.impl);
    await assert.rejects(fetch(certs,{method:'GET'}),{message:'private JWKS transport unavailable'});
    assert.equal(f.calls.length,1);
  });
}

for(const [name,keys] of [
  ['IAM denial',()=>new Response('synthetic denial',{status:403})],
  ['IdP redirect',()=>new Response('',{status:302,headers:{location:'https://never-contact.invalid'}})],
  ['IdP network failure',()=>{throw new Error('fixture upstream error containing '+metaToken)}],
  ['malformed keyset',()=>Response.json({unexpected:'not-jwks'})],
]){
  test(name+' denies actual signed application bearer without resolving durable identity',async()=>{
    const f=transport({keys}),s=runtime(f);
    assert.deepEqual(await s.request(token()),{ok:false,status:401,code:'auth_invalid',message:'bearer credential invalid'});
    assert.equal(s.lookups(),0); assert.equal(f.calls.length,2);
  });
}

test('real RS256 verification follows IAM retrieval, cached JWKS never suppresses durable revocation',async()=>{
  const f=transport(),s=runtime(f);
  const jwt=token({realm_access:{roles:['admin']}, tenantIds:['ignored']});
  assert.deepEqual(await s.request(jwt),{ok:true,principal:s.principal});
  assert.deepEqual(await s.request(jwt),{ok:true,principal:s.principal});
  assert.equal(f.calls.length,2); assert.equal(s.lookups(),2);
  s.revoke();
  assert.equal((await s.request(jwt)).ok,false);
  assert.equal(s.lookups(),3);
  assert.equal(f.calls.length,2);
});

test('valid signature does not bypass application issuer, audience or allowed client',async()=>{
  const f=transport(),s=runtime(f);
  for(const claims of [{iss:'https://other.invalid/realms/x'},{aud:'wrong'},{azp:'wrong'},{typ:'ID'}]){
    assert.equal((await s.request(token(claims))).ok,false);
  }
  assert.equal(s.lookups(),0);
});

test('trusted remote fetch and tests-only key resolver cannot coexist',()=>{
  assert.throws(()=>createKeycloakVerifier({
    issuer,audience,allowedClients:[clientId],lookupPrincipal:async()=>null,
    remoteJwksFetch:async()=>assert.fail('unexpected fetch'),jwks:async()=>assert.fail('unexpected resolver'),
  }));
});
