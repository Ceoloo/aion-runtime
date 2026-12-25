/** Direct exercise of existing candidate handler. No listener, provider, live DB or tool call. */
import { DatabaseSync } from 'node:sqlite';
import { validateProposal, digest } from './contract.mjs';
import { GovernedConnectorGateway, handleConnectorRoute } from '../../../dist/interop/connector-gateway.js';
import { RuntimeConnectorRegistry } from '../../../dist/interop/connector-registry.js';
import { runWithTenant, currentTenantId } from '../../../dist/tenant-context.js';
import { createAgentActor, capability } from '@aion/core';

/** Model of immutable receipt persistence, explicitly not real AION Data/PostgreSQL/RLS. */
export class ReceiptFixture {
  constructor(file) {
    this.db=new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS receipts(k TEXT PRIMARY KEY, contents TEXT NOT NULL);');
    this.mode='normal'; this.onAccept=()=>true; this.writes=0;
  }
  key(x) { return JSON.stringify([x.tenantId,x.source,x.sourceInstance,x.externalRef]); }
  scoped(x,y) { return ['tenantId','source','sourceInstance','externalRef','principalId','principalKind','actorId'].every(k=>x[k]===y[k]); }
  async acceptOnce(input) {
    if (currentTenantId()!==input.tenantId || !this.onAccept(input)) return null;
    if (this.mode==='fail_before') throw Error('synthetic failure before commit');
    this.db.exec('BEGIN IMMEDIATE');
    let receipt,inserted=false;
    try {
      const row=this.db.prepare('SELECT contents FROM receipts WHERE k=?').get(this.key(input));
      if (row) {
        receipt=JSON.parse(row.contents);
        if (!this.scoped(input,receipt)||receipt.capability!==input.capability) { this.db.exec('ROLLBACK');return null; }
      } else {
        receipt={...input,state:'received',createdAt:new Date().toISOString()};
        this.db.prepare('INSERT INTO receipts VALUES(?,?)').run(this.key(input),JSON.stringify(receipt));inserted=true;this.writes++;
      }
      this.db.exec('COMMIT');
    } catch(e){this.db.exec('ROLLBACK');throw e;}
    if (this.mode==='fail_after') throw Error('synthetic acknowledgment lost after commit');
    if (this.mode==='corrupt_after') return {inserted,receipt:{...receipt,dispatch:'enabled',state:'dispatched'}};
    return {inserted,receipt};
  }
  async getReceipt(key) {
    if (currentTenantId()!==key.tenantId) return null;
    const row=this.db.prepare('SELECT contents FROM receipts WHERE k=?').get(this.key(key));
    const r=row?JSON.parse(row.contents):null;
    return r&&this.scoped(key,r)?r:null;
  }
  count() { return this.db.prepare('SELECT count(*) AS n FROM receipts').get().n; }
  close() { this.db.close(); }
}

/** Separate local synthetic artifact journal; Runtime never receives proposal, approval or evidence bytes. */
export class ProposalJournal {
  constructor(file) {
    this.db=new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS proposals(issue_key TEXT PRIMARY KEY, ref TEXT UNIQUE NOT NULL, artifact_digest TEXT NOT NULL, state TEXT NOT NULL, request_id TEXT);');
  }
  key(p) { return digest([p.tenantId,p.workspaceId,p.issueId]); }
  bind(p,checked) {
    const k=this.key(p);
    this.db.prepare("INSERT INTO proposals(issue_key,ref,artifact_digest,state) VALUES(?,?,?,'prepared') ON CONFLICT(issue_key) DO NOTHING").run(k,checked.externalRef,checked.artifactDigest);
    const row=this.db.prepare('SELECT * FROM proposals WHERE issue_key=?').get(k);
    if(!row||row.ref!==checked.externalRef||row.artifact_digest!==checked.artifactDigest) throw Error('ISSUE_ARTIFACT_CONFLICT_REVIEW_REQUIRED');
    return row;
  }
  claim(ref) {
    return this.db.prepare("UPDATE proposals SET state='receipt_uncertain' WHERE ref=? AND state='prepared'").run(ref).changes===1;
  }
  record(ref,state,requestId=null) {
    this.db.prepare('UPDATE proposals SET state=?,request_id=COALESCE(?,request_id) WHERE ref=?').run(state,requestId,ref);
  }
  row(p) { return this.db.prepare('SELECT * FROM proposals WHERE issue_key=?').get(this.key(p)); }
  close(){this.db.close();}
}

export function buildBoundary(store, {tenantId='fixture-tenant',sourceInstance='fixture-forge', actor, principal}={}) {
  actor ??= createAgentActor({name:'Synthetic Forge fixture',purpose:'receipt-only proof',owner:'fixture-admin',tenantId,permissions:['interop.reference.read','interop.intent.submit','code.review'].map(capability),revocationState:'active'});
  principal ??= {principalId:'fixture-forge-principal',actorId:actor.actorId,kind:'agent-worker',tenantIds:[tenantId],roles:['invoke']};
  let row={tenantId,source:'forge',sourceInstance,principalId:principal.principalId,actorId:actor.actorId,principalKind:principal.kind,status:'active',version:1,expiresAt:new Date(Date.now()+600000).toISOString(),permissions:['reference.read','intent.submit'],capabilities:['code.review']};
  let actualActor=actor,referenceReads=0,ingressCalls=0;
  // No dispatch or provider port wired. Fake reference ledger stays empty.
  const registry=new RuntimeConnectorRegistry({authMode:'required',
    bindings:{getActive:async()=>row},
    actors:{get:async()=>actualActor},
    links:{get:async()=>{referenceReads++;return null;}}
  });
  store.onAccept=input=>row?.status==='active'&&row.version===input.bindingVersion&&row.tenantId===input.tenantId&&row.actorId===input.actorId&&row.capabilities.includes(input.capability)&&Date.parse(row.expiresAt)>Date.now();
  const gw=new GovernedConnectorGateway(registry,store);
  const path='/v1/connectors/forge/'+sourceInstance;
  const call=(method,p,b,t=tenantId,pr=principal)=>runWithTenant(t,async()=>{
    ingressCalls++;
    return handleConnectorRoute(method,p,gw,pr,async()=>b);
  });
  return {actor,principal,tenantId,sourceInstance,call,path,
    setBinding:patch=>{row={...row,...patch};},
    setActor:a=>{actualActor=a;},
    ingressCalls:()=>ingressCalls,
    // No provider port or command/execution creation API is wired to this fixture.
    observations:()=>({referenceReads,receiptRows:store.count()})};
}

function assertReceipt(r,checked) {
  const a=r?.body?.receipt;
  return (r.status===200||r.status===202)&&a&&a.externalRef===checked.externalRef&&a.capability===checked.capability&&a.state==='received'&&a.dispatch==='disabled'&&typeof a.requestId==='string';
}

/** Sequential client facade (synthetic artifact check + receipt-only request).
 * Never retries an uncertain POST; GET only same opaque externalRef. The local resume
 * journal is illustrative fixture evidence, not canonical Data dispatch authority.
 */
export async function submitProposal(p,trusted,journal,boundary) {
  const checked=validateProposal(p,trusted);
  if(p.tenantId!==boundary.tenantId||p.sourceInstance!==boundary.sourceInstance) throw Error('CLIENT_SCOPE_MISMATCH');
  const row=journal.bind(p,checked);
  if (row.state==='receipt_uncertain') return reconcileProposal(p,trusted,journal,boundary);
  if (row.state==='received') {
    const r=await boundary.call('GET',boundary.path+'/intents/'+encodeURIComponent(checked.externalRef));
    if(assertReceipt(r,checked)&&r.body.receipt.requestId===row.request_id) return {state:'received',receipt:r.body.receipt,replayed:true,authority:'none'};
    journal.record(checked.externalRef,'receipt_uncertain');
    return {state:'receipt_uncertain',authority:'none'};
  }
  // Durable "may have submitted" claim BEFORE the call, no blind retry after process loss.
  // Atomic fixture claim; a losing caller can only reconcile and never dispatch.
  if(!journal.claim(checked.externalRef)) return reconcileProposal(p,trusted,journal,boundary);
  let r;
  try { r=await boundary.call('POST',boundary.path+'/intents',{externalRef:checked.externalRef,capability:checked.capability}); }
  catch { return {state:'receipt_uncertain',authority:'none'}; }
  if (assertReceipt(r,checked)) {
    journal.record(checked.externalRef,'received',r.body.receipt.requestId);
    return {state:'received',receipt:r.body.receipt,replayed:r.status===200,authority:'none'};
  }
  // Even a 4xx is not a permit to invent a different ID or invoke a provider.
  return {state:'receipt_uncertain',authority:'none',status:r.status};
}
export async function reconcileProposal(p,trusted,journal,boundary) {
  const checked=validateProposal(p,trusted);
  if(p.tenantId!==boundary.tenantId||p.sourceInstance!==boundary.sourceInstance) throw Error('CLIENT_SCOPE_MISMATCH');
  const old=journal.row(p);
  if(!old||old.ref!==checked.externalRef||old.artifact_digest!==checked.artifactDigest) throw Error('RECONCILE_UNKNOWN_ARTIFACT');
  let r;
  try{r=await boundary.call('GET',boundary.path+'/intents/'+encodeURIComponent(checked.externalRef));}
  catch{return {state:'receipt_uncertain',authority:'none'};}
  if(!assertReceipt(r,checked)||(old.request_id&&r.body.receipt.requestId!==old.request_id)) return {state:'receipt_uncertain',authority:'none',status:r.status};
  journal.record(checked.externalRef,'received',r.body.receipt.requestId);
  return {state:'received',receipt:r.body.receipt,replayed:true,authority:'none'};
}
