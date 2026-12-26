/** Synthetic test helper only. Real Sentinel signed-token verification,
 * fake canonical repository-shaped records for in-process route tests.
 * No token/key files, server sessions, live provider, database or network.
 * Actual disposable PG suite injects same local verifier over real Data.
 */
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createKeycloakVerifier,createRuntimePrincipalLookup} from '@aion/sentinel';
import {createHumanActor,createServiceDefinition,capability} from '@aion/core';
import {loadConfig} from '../../dist/config.js';
import {handleGatewayRequest} from '../../dist/gateway.js';
import {currentTenantId} from '../../dist/tenant-context.js';
import {ASSISTANT_CONNECTION_PATH} from '../../dist/auth/assistant-connection.js';
import {ASSISTANT_FIXTURE_ISSUER,ASSISTANT_FIXTURE_AUDIENCE,ASSISTANT_FIXTURE_CLIENT,ASSISTANT_FIXTURE_DATABASE} from '../../dist/auth/assistant-read-proof.js';

const requireFromSentinel=createRequire(new URL(import.meta.resolve('@aion/sentinel')));
const {createLocalJWKSet}=await import(pathToFileURL(requireFromSentinel.resolve('jose')).href);
export const issuer=ASSISTANT_FIXTURE_ISSUER, audience=ASSISTANT_FIXTURE_AUDIENCE, clientId=ASSISTANT_FIXTURE_CLIENT;
export const tenantA='fixture-tenant-a', tenantB='fixture-tenant-b';
export const subjectA='fixture-operator-alice', subjectB='fixture-operator-bob';
export const principalA='fixture-assistant-read-alice',principalB='fixture-assistant-read-bob';
export const dummyRoot='/tmp/aion-assistant-disposable.AB12cd34';
export const socketUrl=(root,role='aion_app',db=ASSISTANT_FIXTURE_DATABASE)=>
  'postgresql://'+role+'@localhost:5432/'+db+'?host='+encodeURIComponent(root+'/socket');
export function proofEnv(root=dummyRoot){
  return {
    AION_ENVIRONMENT:'local',DATABASE_URL:socketUrl(root),DATABASE_SSL:'false',PORT:'18083',
    AION_AUTH_PROVIDER:'keycloak',AION_AUTH_MODE:'required',AION_KEYCLOAK_ISSUER:issuer,
    AION_KEYCLOAK_AUDIENCE:audience,AION_KEYCLOAK_ALLOWED_CLIENTS:clientId,
    AION_ASSISTANT_READ_PROOF:'true',AION_ASSISTANT_READ_PROOF_PRINCIPAL_IDS:[principalA,principalB].join(','),
    GHL_BACKEND:'fake',HARNESSROUTER_ENABLED:'false',RUN_SMOKE_ON_BOOT:'false',
  };
}
export function createFixtureKeys(){
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const {privateKey:badKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...publicKey.export({format:'jwk'}),kid:'synthetic-assistant-key',alg:'RS256',use:'sig'};
  const jwks=createLocalJWKSet({keys:[jwk]});
  const issue=(subject,options={})=>{
    const now=Math.floor(Date.now()/1000);
    const enc=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
    const text=enc({alg:'RS256',kid:jwk.kid})+'.'+enc({
      iss:issuer,aud:audience,azp:clientId,sub:subject,typ:'Bearer',iat:now,exp:now+120,
      ...(options.claims??{}),
    });
    return text+'.'+sign('RSA-SHA256',Buffer.from(text),options.badSignature?badKey:privateKey).toString('base64url');
  };
  const verifier=(auth,data)=>createKeycloakVerifier({
    ...auth.keycloak,jwks,lookupPrincipal:createRuntimePrincipalLookup({
      getBinding:id=>data.identityBindings.getActive(id),
      getActor:id=>data.actors.get(id),
    }),
  });
  return {issue,verifier};
}
export const tokenSha256=token=>createHash('sha256').update(token).digest('hex');
export function fixtureRecords(){
  const alice=createHumanActor({name:'Synthetic Alice',permissions:[capability('fixture.read')],maxRiskLevel:'R1'});
  const bob=createHumanActor({name:'Synthetic Bob',permissions:[capability('fixture.prepare')],maxRiskLevel:'R2'});
  const bindingA={issuer,subject:subjectA,clientId,principalId:principalA,actorId:alice.actorId,
    kind:'operator',tenantIds:[tenantA],roles:['invoke'],status:'active'};
  const bindingB={issuer,subject:subjectB,clientId,principalId:principalB,actorId:bob.actorId,
    kind:'operator',tenantIds:[tenantB],roles:['invoke'],status:'active'};
  const services=[
    createServiceDefinition({name:'fixture.read',version:1,owner:'synthetic',riskLevel:'R0'}),
    createServiceDefinition({name:'fixture.prepare',version:1,owner:'synthetic',riskLevel:'R2',approvalRequired:true}),
  ];
  return {alice,bob,bindingA,bindingB,services};
}
export function gatewayRequest(token,tenant,opts={}){
  const headers={...(token?{authorization:'Bearer '+token}:{}),...(tenant?{'x-aion-tenant-id':tenant}:{}),...opts.headers};
  return {method:opts.method??'GET',url:opts.url??ASSISTANT_CONNECTION_PATH,
    headers,rawHeaders:opts.rawHeaders??Object.entries(headers).flat(),
    async *[Symbol.asyncIterator](){throw Error('fixture request body must never be read');}};
}
/** This is not a session broker, and never claims real identity. Exposes
 * actual compiled Runtime gateway function for cross-candidate OIDC broker
 * fixture tests, with only synthetic records. */
export function createSyntheticAssistantGateway(){
  const records=fixtureRecords(), keys=createFixtureKeys(),config=loadConfig(proofEnv());
  const bindings=new Map([[subjectA,records.bindingA],[subjectB,records.bindingB]]);
  const actors=new Map([[records.alice.actorId,records.alice],[records.bob.actorId,records.bob]]);
  const calls={binding:[],actor:[],catalog:[],disallowed:[]};
  const forbidden=prop=>{calls.disallowed.push(String(prop));throw Error('fixture unexpected mutation or other runtime port');};
  const dataLayer=new Proxy({
    identityBindings:{getActive:async id=>{
      calls.binding.push({id,scope:currentTenantId()});
      if(id.issuer!==issuer || id.clientId!==clientId)return undefined;
      const b=bindings.get(id.subject);
      return b?.status==='active'?b:undefined;
    }},
    actors:new Proxy({get:async id=>{calls.actor.push({id,scope:currentTenantId()});return actors.get(id);}},
      {get:(o,k)=>k in o?o[k]:forbidden(k)}),
    services:new Proxy({list:async status=>{calls.catalog.push({status,scope:currentTenantId()});
      assert.equal(status,'active');return records.services;}},
      {get:(o,k)=>k in o?o[k]:forbidden(k)}),
  },{get:(o,k)=>k in o?o[k]:forbidden(k)});
  const cp=new Proxy({auth:config.auth,keycloakVerifier:keys.verifier(config.auth,dataLayer),
    dataLayer,assistantReadProof:config.assistantReadProof,connectorRestrictedPrincipalIds:[]},
    {get:(o,k)=>k in o?o[k]:forbidden(k)});
  const logs=[];
  const logger={info:(...x)=>logs.push(x),error:(...x)=>logs.push(x),warn:(...x)=>logs.push(x),debug:(...x)=>logs.push(x)};
  return {records,keys,config,cp,calls,logs,bindings,actors,logger,
    async request(token,tenant,opts={}){
      const req=gatewayRequest(token,tenant,opts);
      return handleGatewayRequest(req.method,req.url,req,cp,logger);
    },
  };
}
