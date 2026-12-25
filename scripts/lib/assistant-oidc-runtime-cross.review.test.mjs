/** Cross-candidate proof only: exact server-only CC synthetic OIDC/session
 * broker + actual compiled Runtime gateway/Sentinel/Core with synthetic
 * canonical repo-shaped Data. The OIDC exchange/ID-token verification port
 * is a fixture stub, never a real OIDC provider/session/database.
 *
 * Explicitly supply the separately verified local CC fixture source tree.
 * No paths/imports into normal Runtime/BFF, no credentials or remote I/O.
 */
import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import {realpathSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createSyntheticAssistantGateway,issuer,clientId,subjectA,subjectB,tenantA,tenantB,principalA,principalB,tokenSha256} from '../fixtures/assistant-read-proof-fixture.mjs';
const root=process.env.AION_CC_FIXTURE_ROOT;
assert.ok(process.env.AION_CROSS_ASSISTANT_FIXTURE_ONLY==='1' && root && realpathSync(root)===root,'explicit local CC fixture required');
const imports={
  broker:'lib/assistant/oidc-session.ts',
  stores:'lib/assistant/oidc-session.fixture.ts',
  connection:'lib/assistant/connection.ts',
};
const expected=JSON.parse(process.env.AION_CC_FIXTURE_SHA256??'{}');
for(const [label,path] of Object.entries(imports)){
  const bytes=readFileSync(join(root,path));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),expected[label],label+' exact source hash mismatch');
}
const {createFixtureOidcBroker}=await import(pathToFileURL(join(root,imports.broker)).href);
const {fixtureSessionStores,fixtureAuthorizationUrl}=await import(pathToFileURL(join(root,imports.stores)).href);
const {checkAssistantConnection}=await import(pathToFileURL(join(root,imports.connection)).href);
const realFetch=globalThis.fetch;
let network=0;globalThis.fetch=async()=>{network++;throw Error('fixture no real HTTP');};
after(()=>{globalThis.fetch=realFetch;assert.equal(network,0);});

function setup(){
  const f=createSyntheticAssistantGateway();
  const stores=fixtureSessionStores();
  // Trusted synthetic issuance trace: exact access token digest→subject/client.
  // A real OIDC adapter/mapped authority is not asserted. Runtime independently
  // verifies every signed access token and canonical fixture binding.
  const issued=new Map(),flows=new Map(),exchanges=[];
  const config=tenantId=>({profile:'synthetic-fixture-only',issuer,authorizationEndpoint:issuer+'/protocol/openid-connect/auth',
    clientId,redirectUri:'https://cc.fixture.invalid/auth/oidc/callback',tenantId});
  const c=config(tenantA);
  let expiredOnIssue=false;
  const oidc={
    async authorizationUrl(input){
      flows.set(input.state,input);
      return fixtureAuthorizationUrl(c.authorizationEndpoint,input);
    },
    async exchangeAndValidate(input){
      exchanges.push({state:input.expectedState});
      const stored=flows.get(input.expectedState);
      assert.ok(stored);assert.equal(input.expectedNonce,stored.nonce);
      assert.equal(createHash('sha256').update(input.pkceCodeVerifier,'ascii').digest('base64url'),stored.codeChallenge);
      assert.equal(input.issuer,issuer);assert.equal(input.clientId,clientId);
      const code=new URL(input.callbackUrl).searchParams.get('code');
      const subject=code==='fixture-alice'?subjectA:code==='fixture-bob'?subjectB:null;
      if(!subject)throw Error('unknown synthetic exchange code');
      const accessToken=f.keys.issue(subject,{claims:{jti:randomUUID(),...(expiredOnIssue?{exp:Math.floor(Date.now()/1000)-60}:{})}});
      issued.set(tokenSha256(accessToken),{issuer,subject,clientId});
      // Simulates vetted OIDC exchange output. ID token validation is NOT
      // cryptographically performed in this cross-candidate test fixture.
      return {verification:'vetted-oidc-code-grant',issuer,clientId,subject,nonce:input.expectedNonce,
        accessToken,accessTokenExpiresAt:Date.now()+100000,idTokenExpiresAt:Date.now()+90000,tokenType:'Bearer'};
    },
  };
  const runtime={
    async read(input){
      const hash=tokenSha256(input.accessToken),witness=issued.get(hash);
      assert.deepEqual(witness,{issuer:input.issuer,subject:input.subject,clientId:input.clientId});
      const verified=await f.cp.keycloakVerifier({credential:input.accessToken});
      if(!verified.verified || !verified.principal.tenantIds.includes(input.tenantId) ||
          verified.principal.kind!=='operator')throw Error('canonical fixture identity unavailable');
      const result=await f.request(input.accessToken,input.tenantId);
      if(result.status!==200)throw Error('Runtime read unavailable');
      const expectedIdentity={principalId:verified.principal.principalId,actorId:verified.principal.actorId,
        tenantId:input.tenantId,kind:'operator'};
      assert.deepEqual(result.body.identity,expectedIdentity);
      const binding={verification:'canonical-runtime-read-for-token',issuer:witness.issuer,subject:witness.subject,
        clientId:witness.clientId,tokenSha256:hash,identity:expectedIdentity,checkedAt:result.body.checkedAt,
        connectionJson:JSON.stringify(result.body)};
      return binding;
    },
  };
  const brokerA=createFixtureOidcBroker(config(tenantA),{...stores,oidc,runtime});
  const brokerB=createFixtureOidcBroker(config(tenantB),{...stores,oidc,runtime});
  const begin=broker=>broker.begin({method:'POST',origin:'https://cc.fixture.invalid'});
  const callback=(start,code)=>{
    const url=new URL(c.redirectUri);
    for(const [k,v] of Object.entries({code,state:new URL(start.authorizationUrl).searchParams.get('state'),iss:issuer}))url.searchParams.set(k,v);
    return url.href;
  };
  const login=async (broker,code,priorSessionCookie)=>{
    const flow=await begin(broker);assert.equal(flow.ok,true);
    return {flow,result:await broker.complete({method:'GET',url:callback(flow,code),flowCookie:flow.flow.value,priorSessionCookie})};
  };
  const view=(broker,cookie)=>checkAssistantConnection({},()=>broker.resolve({sessionCookie:cookie}));
  return {f,stores,issued,exchanges,brokerA,brokerB,begin,callback,login,view,
    expireIssue:()=>{expiredOnIssue=true;}};
}
function blocked(view){
  assert.notEqual(view.state,'verified-read-only');assert.equal(view.identity,'unverified');
  assert.deepEqual(view.capabilities,[]);assert.equal(view.authority,'none');assert.equal(view.dispatch,'disabled');assert.equal(view.persistence,'none');
}

test('actual CC broker validated grant fixture to actual Runtime signed access-token gateway and minimal UI DTO',async()=>{
  const x=setup();
  const a=await x.login(x.brokerA,'fixture-alice'),b=await x.login(x.brokerB,'fixture-bob');
  assert.equal(a.result.ok,true);assert.equal(b.result.ok,true);
  const aView=await x.view(x.brokerA,a.result.session.value),bView=await x.view(x.brokerB,b.result.session.value);
  assert.equal(aView.state,'verified-read-only');assert.equal(bView.state,'verified-read-only');
  assert.deepEqual(aView.capabilities.map(v=>v.serviceKey),['fixture.read@1']);
  assert.deepEqual(bView.capabilities.map(v=>v.serviceKey),['fixture.prepare@1']);
  assert.equal(aView.authority,'none');assert.equal(aView.dispatch,'disabled');assert.equal(aView.persistence,'none');
  const records=[...x.stores.sessionRows.values()];
  assert.equal(records.length,2);
  assert.deepEqual(records.map(r=>r.identity.principalId).sort(),[principalA,principalB].sort());
  for(const vault of x.stores.vaultRows.values()){
    assert.ok(!JSON.stringify(a.result).includes(vault.accessToken));
    assert.ok(!JSON.stringify(aView).includes(vault.accessToken));
  }
  assert.ok(!JSON.stringify(aView).includes(principalA));
  assert.deepEqual(x.f.calls.disallowed,[]);
});

test('actual broker cross-tenant opaque cookie replay denied without revoking other valid fixture session',async()=>{
  const x=setup(),a=await x.login(x.brokerA,'fixture-alice'),b=await x.login(x.brokerB,'fixture-bob');
  assert.equal(a.result.ok,true);assert.equal(b.result.ok,true);
  blocked(await x.view(x.brokerA,b.result.session.value));
  blocked(await x.view(x.brokerB,a.result.session.value));
  assert.equal((await x.view(x.brokerA,a.result.session.value)).state,'verified-read-only');
  assert.equal((await x.view(x.brokerB,b.result.session.value)).state,'verified-read-only');
});

test('browser/state pair and single-use callback, session read closure and logout are enforced',async()=>{
  const x=setup(),a=await x.begin(x.brokerA),b=await x.begin(x.brokerB);
  assert.equal(a.ok,true);assert.equal(b.ok,true);
  const callback=x.callback(a,'fixture-alice');
  const wrong=await x.brokerA.complete({method:'GET',url:callback,flowCookie:b.flow.value});
  assert.equal(wrong.ok,false);assert.equal(x.exchanges.length,0);
  const good=await x.brokerA.complete({method:'GET',url:callback,flowCookie:a.flow.value});
  assert.equal(good.ok,true);
  const replay=await x.brokerA.complete({method:'GET',url:callback,flowCookie:a.flow.value});
  assert.equal(replay.ok,false);assert.equal(x.exchanges.length,1);
  const session=await x.brokerA.resolve({sessionCookie:good.session.value});
  assert.ok(session);
  assert.ok(await session.readConnection());
  await assert.rejects(session.readConnection());
  const logout=await x.brokerA.logout({method:'POST',origin:'https://cc.fixture.invalid',sessionCookie:good.session.value});
  assert.equal(logout.ok,true);
  blocked(await x.view(x.brokerA,good.session.value));
});

test('actual Runtime canonical revocation and expired signed token invalidate synthetic OIDC session',async()=>{
  const x=setup(),a=await x.login(x.brokerA,'fixture-alice');assert.equal(a.result.ok,true);
  x.f.bindings.set(subjectA,{...x.f.records.bindingA,status:'revoked'});
  blocked(await x.view(x.brokerA,a.result.session.value));
  assert.equal(x.stores.sessionRows.size,0);
  assert.equal(x.stores.vaultRows.size,0);
  const y=setup();y.expireIssue();
  const login=await y.login(y.brokerA,'fixture-alice');
  assert.equal(login.result.ok,false);assert.equal(y.stores.sessionRows.size,0);
  assert.equal(y.stores.vaultRows.size,0);
});

test('actual server-only token digest binding defeats vault swap even when other bearer valid',async()=>{
  const x=setup(),a=await x.login(x.brokerA,'fixture-alice'),b=await x.login(x.brokerB,'fixture-bob');
  assert.equal(a.result.ok,true);assert.equal(b.result.ok,true);
  const aRecord=[...x.stores.sessionRows.values()].find(r=>r.identity.principalId===principalA);
  const bRecord=[...x.stores.sessionRows.values()].find(r=>r.identity.principalId===principalB);
  const aVault=x.stores.vaultRows.get(aRecord.vaultRef),bVault=x.stores.vaultRows.get(bRecord.vaultRef);
  x.stores.vaultRows.set(aRecord.vaultRef,{...aVault,accessToken:bVault.accessToken});
  const before=x.f.calls.catalog.length;
  blocked(await x.view(x.brokerA,a.result.session.value));
  assert.equal(x.f.calls.catalog.length,before);
  assert.equal((await x.view(x.brokerB,b.result.session.value)).state,'verified-read-only');
});
