/**
 * Synthetic regression of the actual checked-in CI expressions, not a
 * substitute for GitHub Actions execution or a migration proof. Parse only
 * the reviewed subset of GitHub expression syntax (no eval or arbitrary
 * code); compare pins/branch gates for the exact stacked PR and negatives.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';

const workflow=readFileSync(new URL('../../.github/workflows/ci.yml',import.meta.url),'utf8');
const start=workflow.indexOf('  assistant-exact-dependency-review:\n'),end=workflow.indexOf('  image:\n',start);
assert.ok(start>0&&end>start);
const assistant=workflow.slice(start,end);
const existing=workflow.slice(0,start)+workflow.slice(end);

const CORE='d609d96517e3fb0bf58f1876f12b1f4c9465b252';
const DATA20='dc610fc1dd9190f26dac18ad009971f7d9271889';
const DATA21='bc3c0ceabb1657de8a40bdf71dbe3cacfec91304';
const SENTINEL='36499a6c9421cc3b1a6b3f66252de4594274b347';
const CORE_DEFAULT='7eca6a208224fda0de00e8549ba73d3542b2f2bb';
const DATA_DEFAULT='66f7f9cc5c9ad544073a789342d6fe8b32947582';
const DATA_CONNECTOR_DEFAULT='1cdfd4b21b240da499d2e911a49a7ec4ed612412';
const SENTINEL_DEFAULT='b2ff8d26e0a0c2ed3265bb72440f346fc15d80b7';
const BASE='review/factory-receipt-conformance',BASE_SHA='1b659ccaa55eabe2cf0d2452dceb35e21291d0a3',BRANCH='review/assistant-shared-session',REPO='Ceoloo/aion-runtime';
const expr=(line)=>line.includes('${{')?line.match(/\$\{\{\s*(.*?)\s*\}\}/)?.[1]:line.match(/^\s*if:\s*(.*)$/)?.[1];
const pin=(key)=>existing.split('\n').filter(line=>new RegExp('^\\s+'+key+'[:=]\\s*\\$\\{\\{').test(line)).map(expr);
const branchIf=existing.split('\n').filter(line=>/^\s+if: .*github\.head_ref/.test(line)).map(expr);
const assistantIf=assistant.split('\n').filter(line=>/^\s+if: /.test(line)).map(expr);
assert.equal(pin('AION_CORE_REF').length,3);assert.equal(pin('AION_DATA_REF').length,3);assert.equal(pin('AION_SENTINEL_REF').length,3);
assert.equal(pin('AION_PHASE1_ACL_CHECK').length,1);assert.equal(branchIf.length,5);assert.equal(assistantIf.length,1);

function evaluate(expression,github){
  assert.equal(typeof expression,'string');
  const tokens=[];let i=0;
  const lexer=/\s*(\|\||&&|==|\(|\)|'[^']*'|\d+|github(?:\.[a-zA-Z_][a-zA-Z0-9_]*)+)/y;
  while(i<expression.length){lexer.lastIndex=i;const t=lexer.exec(expression);assert.ok(t,'Unsupported expression token');tokens.push(t[1]);i=lexer.lastIndex;}
  let at=0;
  // GitHub compares string operands case-insensitively; numeric literals
  // in this fixture compare the concrete PR number, not any user-supplied ref.
  function equal(a,b){
    if(typeof a==='string'&&typeof b==='string')return a.toLowerCase()===b.toLowerCase();
    return a===b;
  }
  function primary(){
    const t=tokens[at++];assert.notEqual(t,undefined);
    if(t==='('){const inner=or();assert.equal(tokens[at++],')');return inner;}
    if(t.startsWith("'"))return t.slice(1,-1);
    if(/^\d+$/.test(t))return Number(t);
    assert.match(t,/^github\./);
    return t.split('.').slice(1).reduce((v,k)=>v?.[k],github);
  }
  function comparison(){let a=primary();if(tokens[at]==='=='){at++;a=equal(a,primary());}return a;}
  function and(){let a=comparison();while(tokens[at]==='&&'){at++;const b=comparison();a=a?b:a;}return a;}
  function or(){let a=and();while(tokens[at]==='||'){at++;const b=and();a=a?a:b;}return a;}
  const value=or();assert.equal(at,tokens.length);return value;
}
const context=(opts={})=>{
 const {event='pull_request',head=BRANCH,base=BASE,baseSha=BASE_SHA,number=82,headRepo=REPO,repo=REPO,missing=false}=opts;
 return {event_name:event,head_ref:head,base_ref:base,repository:repo,
   event:missing?{}:{pull_request:{number,base:{sha:baseSha},head:{repo:{full_name:headRepo},sha:'fixture-reviewed-head'}}}};
};
function select(g){
 return {core:pin('AION_CORE_REF').map(e=>evaluate(e,g)),data:pin('AION_DATA_REF').map(e=>evaluate(e,g)),
   sentinel:pin('AION_SENTINEL_REF').map(e=>evaluate(e,g)),acl:evaluate(pin('AION_PHASE1_ACL_CHECK')[0],g),
   asserts:branchIf.map(e=>evaluate(e,g)),newJob:evaluate(assistantIf[0],g)};
}
const triple=x=>[x,x,x];
const candidate={core:triple(CORE),data:triple(DATA20),sentinel:triple(SENTINEL),acl:'1',asserts:[true,true,true,true,true]};
const fallback={core:triple(CORE_DEFAULT),data:[DATA_DEFAULT,DATA_DEFAULT,DATA_CONNECTOR_DEFAULT],sentinel:triple(SENTINEL_DEFAULT),acl:'0',asserts:[false,false,false,false,false]};

test('exact same-repo #82 and exact #81 base retains reviewed 20-migration CI baseline; distinct source-only job',()=>{
  assert.deepEqual(select(context()),{...candidate,newJob:true});
  assert.ok(assistant.includes('AION_DATA_REF: '+DATA21));
  assert.ok(!existing.includes(DATA21),'0021 must not enter existing verify/image/connector gates');
});
test('same-named fork, wrong PR/base/sha, missing event and non-PR never select the #82 special pins or job',()=>{
  for(const delta of [{headRepo:'fork/aion-runtime'},{number:83},{base:'main'},{baseSha:'0'.repeat(40)},
    {head:'review/unrelated'},{head:'Review/Assistant-Shared-Session',number:83},{missing:true},
    {event:'push'},{event:'pull_request_target'},{event:'workflow_dispatch'}]){
    assert.deepEqual(select(context(delta)),{...fallback,newJob:false},JSON.stringify(delta));
  }
});
test('prior integration, private keycloak and factory review branches preserve exact old choices',()=>{
  assert.deepEqual(select(context({head:'integration/phase1-runtime-exact-candidates',number:79,base:'main'})),{
    core:triple(CORE),data:triple(DATA20),sentinel:triple(SENTINEL_DEFAULT),acl:'1',asserts:[true,false,true,true,false],newJob:false,
  });
  assert.deepEqual(select(context({head:'review/private-keycloak-jwks-iam',number:80,base:'main'})),{...candidate,newJob:false});
  assert.deepEqual(select(context({head:'review/factory-receipt-conformance',number:81,base:'main'})),{...candidate,newJob:false});
  assert.deepEqual(select(context({head:'review/factory-receipt-conformance',number:81,headRepo:'fork/aion-runtime',base:'main'})),{...fallback,newJob:false});
});
test('main push/release default pins and publish-only predicate are unchanged; PR image never pushes',()=>{
  for(const g of [context({event:'push',head:'',missing:true}),context({event:'push',head:'execution-platform-v9',missing:true})])assert.deepEqual(select(g),{...fallback,newJob:false});
  const image=workflow.slice(workflow.indexOf('  image:\n'),workflow.indexOf('  sentinel-image-smoke:\n'));
  assert.match(image,/if: >-\n\s+github\.event_name == 'push' &&\n\s+\(github\.ref == 'refs\/heads\/main' \|\|\n\s+startsWith\(github\.ref, 'refs\/tags\/execution-platform-v'\)\)/);
  assert.match(image,/push: true/);
  const smoke=workflow.slice(workflow.indexOf('  sentinel-image-smoke:\n'),workflow.indexOf('  connector-registry-candidate:\n'));
  assert.match(smoke,/if: github\.event_name == 'pull_request'/);assert.match(smoke,/push: false/);assert.doesNotMatch(smoke,/push: true/);
});
test('new #82 source-only job exact pins/read permission/head checkout, no DB/services/secrets/deploy',()=>{
  assert.match(assistant,/permissions:\n\s+contents: read\n/);
  assert.doesNotMatch(assistant,/packages:|id-token:|secrets\.|services:|DATABASE_URL|MIGRATION_DATABASE_URL|docker\/|push: true|npm run acceptance|npm run proof:/);
  assert.ok(assistant.includes('AION_CORE_REF: '+CORE)&&assistant.includes('AION_DATA_REF: '+DATA21)&&assistant.includes('AION_SENTINEL_REF: '+SENTINEL));
  assert.match(assistant,/ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}\n\s+persist-credentials: false/);
  assert.match(assistant,/test "\$\(git rev-parse HEAD\)" = "\$EXPECTED_RUNTIME_HEAD"/);
  for(const [dir,ref] of [['aion-core','CORE'],['aion-data','DATA'],['aion-data/vendor/aion-core','CORE'],['aion-sentinel','SENTINEL']]){
    assert.ok(assistant.includes('test "$(git -C vendor/'+dir+' rev-parse HEAD)" = "$AION_'+ref+'_REF"'));
  }
  assert.match(assistant,/node scripts\/setup-deps\.mjs/);assert.match(assistant,/npm run typecheck/);assert.match(assistant,/npm run test:gateway/);
  for(const p of ['assistant-connection.review.test.mjs','assistant-read-proof-gateway.test.mjs','assistant-shared-profile.review.test.mjs'])assert.ok(assistant.includes(p));
});
