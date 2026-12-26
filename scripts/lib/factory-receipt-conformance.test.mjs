import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {digest,sha256,externalRef,approvalDigest,issueTuple,validateProposal} from './factory-receipt-fixtures/contract.mjs';
import {ReceiptFixture,ProposalJournal,buildBoundary,submitProposal,reconcileProposal} from './factory-receipt-fixtures/runtime-boundary.mjs';
import {evaluateFixtureEligibility,InertHarnessFixture} from './factory-receipt-fixtures/provider-eligibility.mjs';

const syntheticDiff='diff --git a/fixture.txt b/fixture.txt\n--- a/fixture.txt\n+++ b/fixture.txt\n@@ -1 +1 @@\n-before\n+after\n';
let networkAttempts=0;
globalThis.fetch=async()=>{networkAttempts++;throw Error('NETWORK_DISABLED_IN_TEST');};
function fixture(){
  const p={schema:'aion.factory.proposal.v1',tenantId:'fixture-tenant',workspaceId:'fixture-workspace',source:'forge',
    sourceInstance:'fixture-forge',externalRef:'',issueId:'fixture-issue-1',issueRevision:'rev-1',repoId:'fixture-repo-1',
    baseSha:'a'.repeat(40),headSha:'b'.repeat(40),allowedPaths:['fixture.txt'],authorId:'fixture-builder',
    diffSha256:sha256(syntheticDiff),planApproval:{actorId:'fixture-maintainer',digest:''},
    testEvidence:{headSha:'b'.repeat(40),digest:digest(['test','b'.repeat(40),'fixture PASS']),passed:true},
    reviewEvidence:{actorId:'fixture-independent',headSha:'b'.repeat(40),digest:digest(['review','b'.repeat(40),'fixture approved']),verdict:'approved'},
    ciEvidence:{headSha:'b'.repeat(40),digest:digest(['ci','b'.repeat(40),'fixture PASS']),passed:true},
    proposalRef:'fixture-proposal-1',repairCount:0,dispatch:'disabled',authority:'none',evidenceKind:'synthetic_fixture'};
  p.externalRef=externalRef(p);p.planApproval.digest=approvalDigest(p);
  const trusted={kind:'synthetic_fixture',active:true,issueTuple:structuredClone(issueTuple(p)),sourceInstance:p.sourceInstance,authorId:p.authorId,
    planApproval:structuredClone(p.planApproval),headSha:p.headSha,proposalRef:p.proposalRef,repairCount:p.repairCount,diff:syntheticDiff,
    changedPaths:['fixture.txt'],testEvidence:structuredClone(p.testEvidence),reviewEvidence:structuredClone(p.reviewEvidence),ciEvidence:structuredClone(p.ciEvidence)};
  const dir=mkdtempSync(join(tmpdir(),'aion-factory-receipt-only-'));
  let store=new ReceiptFixture(join(dir,'receipts.sqlite')),journal=new ProposalJournal(join(dir,'proposals.sqlite'));
  let boundary=buildBoundary(store);
  return {p,trusted, get store(){return store},get journal(){return journal},get boundary(){return boundary},
    restart(){const {actor,principal}=boundary;store.close();journal.close();store=new ReceiptFixture(join(dir,'receipts.sqlite'));journal=new ProposalJournal(join(dir,'proposals.sqlite'));boundary=buildBoundary(store,{actor,principal});},
    cleanup(){store.close();journal.close();rmSync(dir,{recursive:true,force:true});}};
}
const mutate=(p,fn)=>{const x=structuredClone(p);fn(x);return x;};
async function withFixture(fn){const f=fixture();try{await fn(f);}finally{assert.equal(networkAttempts,0);f.cleanup();}}
test('baseline synthetic package valid before receipt ingress',()=>withFixture(async f=>{
  const x=validateProposal(f.p,f.trusted);assert.equal(x.dispatch,'disabled');assert.equal(x.authority,'none');
  assert.equal(f.store.count(),0);
}));
test('actual Gateway route receives only opaque reference/capability, first=202 and replay=200, no run reference',()=>withFixture(async f=>{
  const b={externalRef:f.p.externalRef,capability:'code.review'};
  const a=await f.boundary.call('POST',f.boundary.path+'/intents',b);
  assert.equal(a.status,202);
  assert.deepEqual(Object.keys(a.body.receipt).sort(),['capability','createdAt','dispatch','externalRef','requestId','state'].sort());
  assert.equal(a.body.receipt.state,'received');assert.equal(a.body.receipt.dispatch,'disabled');
  const z=await f.boundary.call('POST',f.boundary.path+'/intents',b);
  assert.equal(z.status,200);assert.equal(z.body.receipt.requestId,a.body.receipt.requestId);
  assert.equal(f.store.count(),1);
  const ref=await f.boundary.call('GET',f.boundary.path+'/references/'+encodeURIComponent(f.p.externalRef));
  assert.equal(ref.status,404);assert.equal(f.boundary.observations().referenceReads,1);
}));
test('artifact, approval, dispatch/provider and caller identity never pass as receipt payload',()=>withFixture(async f=>{
  for(const extra of [{proposal:f.p},{approval:f.p.planApproval},{dispatch:true},{provider:'fake-adapter'},{tenantId:f.p.tenantId},{actorId:f.p.authorId},{headSha:f.p.headSha},{requestId:'caller'},{prompt:'untrusted'}]){
    const x=await f.boundary.call('POST',f.boundary.path+'/intents',{externalRef:f.p.externalRef,capability:'code.review',...extra});
    assert.equal(x.status,400);
  }
  assert.equal(f.store.count(),0);
}));
test('actual registry denies anonymous, wrong tenant, wrong installation, unknown source, operator, foreign actor, undeclared capability',()=>withFixture(async f=>{
  const path=f.boundary.path+'/intents',b={externalRef:f.p.externalRef,capability:'code.review'};
  const p=f.boundary.principal;
  for(const [rt,body,tenant,principal,status] of [
    [path,b,f.p.tenantId,null,401],
    [path,b,'fixture-other',p,403],
    ['/v1/connectors/forge/other/intents',b,f.p.tenantId,p,403],
    ['/v1/connectors/linear/fixture-forge/intents',b,f.p.tenantId,p,400],
    [path,b,f.p.tenantId,{...p,kind:'operator'},403],
    [path,b,f.p.tenantId,{...p,roles:['register']},403],
    [path,b,f.p.tenantId,{...p,actorId:'act_other'},403],
    [path,{...b,capability:'deployment.execute'},f.p.tenantId,p,403],
  ]) assert.equal((await f.boundary.call('POST',rt,body,tenant,principal)).status,status);
  assert.equal(f.store.count(),0);
}));
test('read-only, expired, revoked binding and Core forbidden capability deny receipt submission',()=>withFixture(async f=>{
  const b={externalRef:f.p.externalRef,capability:'code.review'},path=f.boundary.path+'/intents';
  f.boundary.setBinding({permissions:['reference.read'],capabilities:[]});
  assert.equal((await f.boundary.call('POST',path,b)).status,403);
  f.boundary.setBinding({permissions:['reference.read','intent.submit'],capabilities:['code.review'],expiresAt:new Date(Date.now()-1).toISOString()});
  assert.equal((await f.boundary.call('POST',path,b)).status,403);
  f.boundary.setBinding({expiresAt:new Date(Date.now()+600000).toISOString(),status:'revoked'});
  assert.equal((await f.boundary.call('POST',path,b)).status,403);
  f.boundary.setBinding({status:'active'});
  f.boundary.setActor({...f.boundary.actor,forbiddenCapabilities:['code.review']});
  assert.equal((await f.boundary.call('POST',path,b)).status,403);assert.equal(f.store.count(),0);
}));
test('scope/ref/approval/diff/identity/evidence/unknown keys fail before receipt ingress',()=>withFixture(async f=>{
  const invalid=[
    p=>{p.tenantId='fixture-other';p.externalRef=externalRef(p);p.planApproval.digest=approvalDigest(p);},
    p=>{p.issueRevision='rev-2';p.externalRef=externalRef(p);p.planApproval.digest=approvalDigest(p);},
    p=>{p.repoId='fixture-other-repo';p.externalRef=externalRef(p);p.planApproval.digest=approvalDigest(p);},
    p=>{p.allowedPaths=['../other'];p.externalRef=externalRef(p);p.planApproval.digest=approvalDigest(p);},
    p=>{p.allowedPaths=['.github/workflows/publish.yml'];p.externalRef=externalRef(p);p.planApproval.digest=approvalDigest(p);},
    p=>{p.externalRef='forged-ref';},
    p=>{p.planApproval.actorId=p.authorId;p.planApproval.digest=approvalDigest(p);},
    p=>{p.planApproval.actorId='forged-human';p.planApproval.digest=approvalDigest(p);},
    p=>{p.planApproval.digest='c'.repeat(64);},
    p=>{p.diffSha256='c'.repeat(64);},
    p=>{p.headSha='c'.repeat(40);},
    p=>{p.testEvidence.digest='c'.repeat(64);},
    p=>{p.testEvidence.passed=false;},
    p=>{p.reviewEvidence.actorId=p.authorId;},
    p=>{p.reviewEvidence.verdict='block';},
    p=>{p.reviewEvidence.headSha=p.baseSha;},
    p=>{p.ciEvidence.passed=false;},
    p=>{p.ciEvidence.digest='c'.repeat(64);},
    p=>{p.repairCount=3;},
    p=>{p.proposalRef='another-ref';},
    p=>{p.dispatch='enabled';},
    p=>{p.authority='human_approval';},
    p=>{p.evidenceKind='production';},
    p=>{p.provider='forged-provider';},
  ];
  for(const edit of invalid) await assert.rejects(submitProposal(mutate(f.p,edit),f.trusted,f.journal,f.boundary));
  await assert.rejects(submitProposal(f.p,{...f.trusted,changedPaths:['unapproved.txt']},f.journal,f.boundary));
  await assert.rejects(submitProposal(f.p,{...f.trusted,active:false},f.journal,f.boundary));
  await assert.rejects(submitProposal(f.p,null,f.journal,f.boundary));
  assert.equal(f.boundary.ingressCalls(),0);assert.equal(f.store.count(),0);
}));
test('valid client proposal, repeated/restarted requests preserve same receipt and never grant authority',()=>withFixture(async f=>{
  const first=await submitProposal(f.p,f.trusted,f.journal,f.boundary);
  assert.equal(first.state,'received');assert.equal(first.authority,'none');
  const same=await submitProposal(f.p,f.trusted,f.journal,f.boundary);
  assert.equal(same.receipt.requestId,first.receipt.requestId);
  f.restart();
  const resumed=await submitProposal(f.p,f.trusted,f.journal,f.boundary);
  assert.equal(resumed.receipt.requestId,first.receipt.requestId);assert.equal(resumed.receipt.dispatch,'disabled');
  assert.equal(f.store.count(),1);assert.equal(f.store.writes,0);
}));
test('concurrent duplicate submits cannot mint another reference or receipt',()=>withFixture(async f=>{
  const jobs=await Promise.all(Array.from({length:10},()=>submitProposal(f.p,f.trusted,f.journal,f.boundary)));
  assert.equal(f.store.count(),1);assert.equal(f.store.writes,1);
  const observed=jobs.filter(x=>x.receipt).map(x=>x.receipt.requestId);assert.equal(new Set(observed).size,1);
  const checked=await submitProposal(f.p,f.trusted,f.journal,f.boundary);assert.equal(checked.state,'received');
}));
test('lost acknowledgment after immutable receipt, restart reconciles original ref via GET only',()=>withFixture(async f=>{
  f.store.mode='fail_after';
  const r=await submitProposal(f.p,f.trusted,f.journal,f.boundary);
  assert.equal(r.state,'receipt_uncertain');assert.equal(r.authority,'none');assert.equal(f.store.count(),1);
  f.restart();
  const z=await submitProposal(f.p,f.trusted,f.journal,f.boundary);
  assert.equal(z.state,'received');assert.equal(z.receipt.dispatch,'disabled');assert.equal(f.store.writes,0);assert.equal(f.boundary.ingressCalls(),1);
}));
test('unknown before immutable receipt cannot be treated as safe retry/failover',()=>withFixture(async f=>{
  f.store.mode='fail_before';
  assert.equal((await submitProposal(f.p,f.trusted,f.journal,f.boundary)).state,'receipt_uncertain');
  f.restart();
  for(let n=0;n<3;n++)assert.equal((await submitProposal(f.p,f.trusted,f.journal,f.boundary)).state,'receipt_uncertain');
  assert.equal(f.store.count(),0);assert.equal(f.store.writes,0);assert.equal(f.boundary.ingressCalls(),3);
}));
test('changed approved issue revision cannot mint new reference during unresolved receipt',()=>withFixture(async f=>{
  f.store.mode='fail_before';
  await submitProposal(f.p,f.trusted,f.journal,f.boundary);
  const p=mutate(f.p,x=>{x.issueRevision='rev-2';x.externalRef=externalRef(x);x.planApproval.digest=approvalDigest(x);});
  const other={...f.trusted,issueTuple:issueTuple(p),planApproval:p.planApproval};
  await assert.rejects(submitProposal(p,other,f.journal,f.boundary),/ISSUE_ARTIFACT_CONFLICT/);
  assert.equal(f.store.count(),0);
}));
test('changed head artifact with same opaque ref is conflict at local evidence journal, not Runtime grant',()=>withFixture(async f=>{
  await submitProposal(f.p,f.trusted,f.journal,f.boundary);
  const p=mutate(f.p,x=>{x.headSha='c'.repeat(40);x.testEvidence.headSha=x.headSha;x.ciEvidence.headSha=x.headSha;x.reviewEvidence.headSha=x.headSha;x.proposalRef='fixture-proposal-2';});
  const changed={...f.trusted,headSha:p.headSha,testEvidence:p.testEvidence,ciEvidence:p.ciEvidence,reviewEvidence:p.reviewEvidence,proposalRef:p.proposalRef};
  assert.equal(p.externalRef,f.p.externalRef);
  await assert.rejects(submitProposal(p,changed,f.journal,f.boundary),/ISSUE_ARTIFACT_CONFLICT/);
  assert.equal(f.store.count(),1);
}));
test('contradictory receipt response from mock persistence is uncertain, never accepted as dispatched',()=>withFixture(async f=>{
  f.store.mode='corrupt_after';
  const r=await submitProposal(f.p,f.trusted,f.journal,f.boundary);
  assert.equal(r.state,'receipt_uncertain');assert.equal(r.authority,'none');
  f.restart();
  assert.equal((await reconcileProposal(f.p,f.trusted,f.journal,f.boundary)).state,'received');
}));
test('revocation after receipt prevents reads/replays, no fallback to general ingress',()=>withFixture(async f=>{
  assert.equal((await submitProposal(f.p,f.trusted,f.journal,f.boundary)).state,'received');
  f.boundary.setBinding({status:'revoked'});
  assert.equal((await submitProposal(f.p,f.trusted,f.journal,f.boundary)).state,'receipt_uncertain');
  const x=await f.boundary.call('POST','/v1/commands',{anything:true});
  assert.equal(x.status,404);assert.equal(f.store.count(),1);
}));
test('Data fixture fresh binding check closes revocation between registry check and receipt insert',()=>withFixture(async f=>{
  f.store.onAccept=()=>false;
  const x=await f.boundary.call('POST',f.boundary.path+'/intents',{externalRef:f.p.externalRef,capability:'code.review'});
  assert.equal(x.status,409);assert.equal(f.store.count(),0);
}));
test('replace compatible fake adapter only BEFORE dispatch; artifact evidence and no-authority invariant unchanged',()=>withFixture(async f=>{
  const d={trustedFixture:true,active:true,protocol:'aion.factory.adapter.v1',tenants:[f.p.tenantId],workspaces:[f.p.workspaceId],capabilities:['code.review'],egress:'none',maxRisk:'R1',maxBudgetUnits:5};
  const adapters=[new InertHarnessFixture('adapter-a'),new InertHarnessFixture('adapter-b')];
  assert.ok(adapters.every(a=>a.supports(a.id)&&a.listHarnesses()[0].capabilities.includes('code.review')));
  const cat=new Map(adapters.map(a=>[a.id,{...d,id:a.id}]));
  const ctx={tenantId:f.p.tenantId,workspaceId:f.p.workspaceId,state:'not_dispatched',priorOutcome:'none',authority:'none',capability:'code.review',protocol:'aion.factory.adapter.v1',risk:'R1',egress:'none',budgetUnits:2};
  const a=evaluateFixtureEligibility(f.p,f.trusted,cat,'adapter-a',ctx);
  const b=evaluateFixtureEligibility(f.p,f.trusted,cat,'adapter-b',ctx);
  assert.equal(a.eligible,true);assert.equal(b.eligible,true);assert.equal(a.artifactDigest,b.artifactDigest);assert.equal(a.externalRef,b.externalRef);
  assert.equal(a.authority,'none');assert.equal(b.dispatch,'disabled');assert.equal(f.boundary.ingressCalls(),0);
  const x=await submitProposal(f.p,f.trusted,f.journal,f.boundary);assert.equal(x.receipt.dispatch,'disabled');
  assert.ok(adapters.every(a=>a.runCalls===0&&a.cancelCalls===0));
}));
test('deny incompatible capability, version, tenant, workspace, egress, risk, budget, inactive or untrusted adapter',()=>withFixture(async f=>{
  const d={id:'adapter',trustedFixture:true,active:true,protocol:'aion.factory.adapter.v1',tenants:[f.p.tenantId],workspaces:[f.p.workspaceId],capabilities:['code.review'],egress:'none',maxRisk:'R1',maxBudgetUnits:5};
  const ctx={tenantId:f.p.tenantId,workspaceId:f.p.workspaceId,state:'not_dispatched',priorOutcome:'none',authority:'none',capability:'code.review',protocol:'aion.factory.adapter.v1',risk:'R1',egress:'none',budgetUnits:2};
  for(const bad of [{capabilities:[]},{protocol:'v0'},{tenants:['other']},{workspaces:['other']},{egress:'public'},{maxRisk:'R0'},{maxRisk:'unknown'},{maxBudgetUnits:1},{active:false},{trustedFixture:false}]){
    const x=evaluateFixtureEligibility(f.p,f.trusted,new Map([['adapter',{...d,...bad}]]),'adapter',ctx);
    assert.equal(x.eligible,false);assert.equal(x.dispatch,'disabled');
  }
  for(const patch of [{priorOutcome:'unknown'},{state:'dispatched'},{authority:'approved'},{tenantId:'other'},{risk:'R3'},{egress:'public'},{budgetUnits:0}]){
    assert.equal(evaluateFixtureEligibility(f.p,f.trusted,new Map([['adapter',d]]),'adapter',{...ctx,...patch}).eligible,false);
  }
  assert.equal(f.store.count(),0);assert.equal(f.boundary.ingressCalls(),0);
}));
