import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Actor, capability, createAgentActor, newActorId, newRunId, newExecutionId } from '@aion/core';
import type { Principal } from '../auth/types.js';
import { runWithTenant } from '../tenant-context.js';
import { RuntimeConnectorRegistry, type ConnectorScope } from './connector-registry.js';

const tenant = 'tenant-a';
const now = Date.parse('2026-12-24T12:00:00Z');
const expiry = new Date(now + 60_000).toISOString();
const read = {source:'paperclip',sourceInstance:'ops-1',operation:'reference.read'};
const submit = {...read, operation:'intent.submit', capability:'code.review'};

function fixture() {
  const actor = createAgentActor({name:'IAN fixture',purpose:'synthetic intake',owner:'human-admin',tenantId:tenant,
    permissions: ['interop.reference.read','interop.intent.submit','code.review'].map(capability),revocationState:'active'});
  const principal: Principal = {principalId:'fixture-principal',actorId:actor.actorId,kind:'agent-worker',tenantIds:[tenant],roles:['invoke']};
  const binding = {tenantId:tenant,source:'paperclip',sourceInstance:'ops-1',principalId:principal.principalId,
    principalKind:principal.kind,actorId:actor.actorId,status:'active',version:1,expiresAt:expiry,
    permissions:['reference.read','intent.submit'],capabilities:['code.review']};
  let row: unknown = binding;
  let currentActor: Actor | undefined = actor;
  let calls = 0;
  let reads = 0;
  let clock = now;
  let link: unknown = {tenantId:tenant,source:'paperclip',sourceInstance:'ops-1',externalRef:'issue:42',
    runId:newRunId(), executionId:newExecutionId(), secret:'never-return-this'};
  const deps = {
    authMode:'required' as const, now:()=>clock,
    bindings:{async getActive(_key: ConnectorScope) { calls++; if (row instanceof Error) throw row; return row; }},
    actors:{async get() {return currentActor;}},
    links:{async get() {reads++; if (link instanceof Error) throw link; return link;}},
  };
  const registry = new RuntimeConnectorRegistry(deps);
  return {registry,deps,principal,actor,binding,
    setRow:(value:unknown)=>{row=value;},
    setActor:(value:Actor|undefined)=>{currentActor=value;},
    setLink:(value:unknown)=>{link=value;},
    setClock:(value:number)=>{clock=value;},
    calls:()=>calls,reads:()=>reads,
  };
}
const scoped = <T>(fn:()=>Promise<T>) => runWithTenant(tenant,fn);

test('explicit read and intent preflight; fresh lookup for each operation', async () => {
  const f=fixture();
  const a=await scoped(()=>f.registry.admit(f.principal,read));
  assert.equal(a.ok,true);
  if(a.ok) assert.deepEqual(a.admission.scope,{tenantId:tenant,source:'paperclip',sourceInstance:'ops-1',
    principalId:f.principal.principalId,principalKind:f.principal.kind,actorId:f.actor.actorId});
  const b=await scoped(()=>f.registry.admit(f.principal,submit));
  assert.equal(b.ok,true);
  assert.equal(f.calls(),2);
});
test('anonymous, open mode, missing context, operator, wrong tenant and role fail closed', async () => {
  const f=fixture();
  assert.equal((await scoped(()=>f.registry.admit(null,read))).ok,false);
  assert.equal((await scoped(()=>new RuntimeConnectorRegistry({...f.deps,authMode:'open'}).admit(f.principal,read))).ok,false);
  assert.equal((await f.registry.admit(f.principal,read)).ok,false);
  for(const p of [
    {...f.principal,kind:'operator' as const}, {...f.principal,tenantIds:['other']},
    {...f.principal,roles:['register' as const]},
  ]) assert.equal((await scoped(()=>f.registry.admit(p,read))).ok,false);
  assert.equal(f.calls(),0);
});
test('rejects caller-asserted identity or forged fields and unknown connector operations', async () => {
  const f=fixture();
  for(const r of [
    {...read,tenantId:tenant}, {...read,actorId:f.actor.actorId}, {...read,principalId:f.principal.principalId},
    {...read,source:'unknown'}, {...read,sourceInstance:'https://host'}, {...read,operation:'execution.dispatch'},
    {...submit,capability:'*'}, {...read,capability:'code.review'},
  ]) assert.deepEqual(await scoped(()=>f.registry.admit(f.principal,r)),{ok:false,status:400,code:'invalid_connector_request'});
  assert.equal(f.calls(),0);
});
test('wrong principal, actor, source, installation, tenant, kind or malformed binding does not authorize', async () => {
  const f=fixture();
  for(const row of [
    undefined, {...f.binding,tenantId:'tenant-b'}, {...f.binding,actorId:newActorId()},
    {...f.binding,principalKind:'service'}, {...f.binding,principalId:'other'}, {...f.binding,source:'forge'},
    {...f.binding,sourceInstance:'other'}, {...f.binding,version:0}, {...f.binding,expiresAt:'invalid'},
    {...f.binding,permissions:['reference.read','reference.read']}, {...f.binding,capabilities:['*']},
  ]) {
    f.setRow(row);
    assert.equal((await scoped(()=>f.registry.admit(f.principal,read))).ok,false);
  }
});
test('read-only and write-only scopes are distinct; deny unlisted capability and explicit Core forbidden', async () => {
  const f=fixture();
  f.setRow({...f.binding,permissions:['reference.read'],capabilities:[]});
  assert.equal((await scoped(()=>f.registry.admit(f.principal,read))).ok,true);
  assert.equal((await scoped(()=>f.registry.admit(f.principal,submit))).ok,false);
  f.setRow({...f.binding,permissions:['intent.submit']});
  assert.equal((await scoped(()=>f.registry.admit(f.principal,read))).ok,false);
  assert.equal((await scoped(()=>f.registry.admit(f.principal,submit))).ok,true);
  f.setRow({...f.binding,capabilities:['deployment.execute']});
  assert.equal((await scoped(()=>f.registry.admit(f.principal,submit))).ok,false);
  f.setRow(f.binding);
  f.setActor({...f.actor,forbiddenCapabilities:[capability('code.review')]});
  assert.equal((await scoped(()=>f.registry.admit(f.principal,submit))).ok,false);
  f.setActor({...f.actor,permissions:[capability('code.review')]});
  assert.equal((await scoped(()=>f.registry.admit(f.principal,submit))).ok,false);
});
test('disabled/revoked/expired binding or agent and mismatched durable actor denied', async () => {
  const f=fixture();
  assert.equal((await scoped(()=>f.registry.admit(f.principal,read))).ok,true);
  for(const status of ['disabled','revoked']) {
    f.setRow({...f.binding,status});
    assert.equal((await scoped(()=>f.registry.admit(f.principal,read))).ok,false);
  }
  f.setRow(f.binding);
  f.setClock(Date.parse(expiry));
  assert.equal((await scoped(()=>f.registry.admit(f.principal,read))).ok,false);
  f.setClock(now);
  for(const actor of [undefined,{...f.actor,tenantId:'other'}, {...f.actor,actorId:newActorId()},
    {...f.actor,revocationState:'revoked' as const}, {...f.actor,revocationState:'suspended' as const}]) {
    f.setActor(actor);
    assert.equal((await scoped(()=>f.registry.admit(f.principal,read))).ok,false);
  }
});
test('service principal requires the durable service actor type', async () => {
  const f=fixture();
  const service=Actor.parse({...f.actor,actorType:'service'});
  const p={...f.principal,kind:'service' as const};
  f.setRow({...f.binding,principalKind:'service'});
  assert.equal((await scoped(()=>f.registry.admit(p,read))).ok,false);
  f.setActor(service);
  assert.equal((await scoped(()=>f.registry.admit(p,read))).ok,true);
});
test('reference read returns minimal scoped IDs only; no read on denied admission', async () => {
  const f=fixture();
  const r=await scoped(()=>f.registry.readReference(f.principal,'paperclip','ops-1','issue:42'));
  assert.equal(r.ok,true);
  if(r.ok) assert.deepEqual(Object.keys(r.reference).sort(),['executionId','externalRef','runId']);
  assert.equal(f.reads(),1);
  f.setRow({...f.binding,status:'revoked'});
  assert.equal((await scoped(()=>f.registry.readReference(f.principal,'paperclip','ops-1','issue:42'))).ok,false);
  assert.equal(f.reads(),1);
  f.setRow(f.binding);
  f.setLink({tenantId:'other',source:'paperclip',sourceInstance:'ops-1',externalRef:'issue:42',runId:newRunId(),executionId:newExecutionId()});
  assert.deepEqual(await scoped(()=>f.registry.readReference(f.principal,'paperclip','ops-1','issue:42')),{ok:false,status:404,code:'reference_unavailable'});
});
test('dependency failure is unavailable and redacted; no fallback', async () => {
  const f=fixture();
  f.setRow(new Error('private SQL error'));
  assert.deepEqual(await scoped(()=>f.registry.admit(f.principal,read)),{ok:false,status:503,code:'connector_unavailable'});
  assert.equal(f.reads(),0);
  f.setRow(f.binding);
  f.setLink(new Error('private DB error'));
  assert.deepEqual(await scoped(()=>f.registry.readReference(f.principal,'paperclip','ops-1','issue:42')),{ok:false,status:503,code:'connector_unavailable'});
});
