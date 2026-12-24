/** Exact Data candidate compatibility on an isolated CI database; never live. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDataLayer, INTEROPERABILITY_SOURCES, CONNECTOR_OPERATIONS } from '@aion/data';
import { createAgentActor, capability, Run, createExecutionObject, newRunId, newRequestId, newCommandId, newCorrelationId } from '@aion/core';
import { RuntimeConnectorRegistry, CONNECTOR_SOURCES, CONNECTOR_ACTIONS } from '../../dist/interop/connector-registry.js';
import { loadConfig } from '../../dist/config.js';
import { buildControlPlane } from '../../dist/control-plane.js';
import { createServer } from '../../dist/server.js';
import { currentTenantId, runWithTenant } from '../../dist/tenant-context.js';

test('Runtime admission + scoped reference lookup use real Data candidate and freshly revoked binding', async () => {
  // Refuse ordinary local or production execution; do not read DATABASE_URL.
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.AION_CONNECTOR_TEST_DISPOSABLE, '1');
  assert.deepEqual(CONNECTOR_SOURCES, INTEROPERABILITY_SOURCES);
  assert.deepEqual(CONNECTOR_ACTIONS, CONNECTOR_OPERATIONS);
  const admin = createDataLayer({
    connectionString:'postgresql://postgres:postgres@127.0.0.1:5432/aion_connector_test',
    tenantContext:currentTenantId,
  });
  let app, cp, server;
  try {
    await admin.pool.query("CREATE ROLE aion_app LOGIN PASSWORD 'ci_connector_app' NOSUPERUSER NOBYPASSRLS");
    await admin.migrate();
    await admin.pool.query('GRANT USAGE ON SCHEMA public TO aion_app');
    await admin.pool.query('GRANT SELECT ON public.actors TO aion_app');
    app = createDataLayer({
      connectionString:'postgresql://aion_app:ci_connector_app@127.0.0.1:5432/aion_connector_test',
      tenantContext:currentTenantId,
    });
    const tenant = 'fixture-tenant';
    const agent = createAgentActor({name:'Synthetic IAN',purpose:'connector fixture',owner:'fixture-admin',
      tenantId:tenant,permissions:['interop.reference.read','interop.intent.submit','code.review'].map(capability)});
    const principal = {principalId:'fixture-ian',actorId:agent.actorId,kind:'agent-worker',tenantIds:[tenant,'fixture-other'],roles:['invoke']};
    const stamp = new Date().toISOString();
    const run = Run.parse({runId:newRunId(),requestId:newRequestId(),commandId:newCommandId(),actorId:agent.actorId,
      correlationId:newCorrelationId(),state:'created',createdAt:stamp,updatedAt:stamp});
    const execution = createExecutionObject({run,agent});
    await runWithTenant(tenant, async () => {
      await admin.actors.save(agent);
      await admin.runs.save(run);
      await admin.executions.save(execution);
      await admin.interoperabilityLinks.bindOnce(
        {tenantId:tenant,source:'paperclip',sourceInstance:'ops-1',externalRef:'issue:42'},
        {runId:run.runId,executionId:execution.executionId},
      );
    });
    await admin.pool.query(`INSERT INTO aion_auth.connector_bindings
      (tenant_id,source,source_instance,principal_id,actor_id,principal_kind,permissions,capabilities,status,expires_at,provisioned_by,changed_by)
      VALUES ($1,'paperclip','ops-1',$2,$3,'agent-worker',ARRAY['reference.read','intent.submit'],
        ARRAY['code.review'],'active',now()+interval '1 hour','fixture-admin','fixture-admin')`,
    [tenant,principal.principalId,agent.actorId]);
    const registry = new RuntimeConnectorRegistry({authMode:'required',bindings:app.connectorBindings,
      actors:app.actors,links:app.interoperabilityLinks});
    const read = () => registry.readReference(principal,'paperclip','ops-1','issue:42');
    assert.deepEqual(await runWithTenant(tenant,read), {ok:true,reference:{
      externalRef:'issue:42',runId:run.runId,executionId:execution.executionId}});
    assert.equal((await runWithTenant('fixture-other',read)).ok,false);
    assert.equal((await read()).ok,false);
    const submit = () => registry.admit(principal,{source:'paperclip',sourceInstance:'ops-1',operation:'intent.submit',capability:'code.review'});
    assert.equal((await runWithTenant(tenant,submit)).ok,true);
    const config = loadConfig({
      AION_ENVIRONMENT:'local', DATABASE_URL:'postgresql://aion_app:ci_connector_app@127.0.0.1:5432/aion_connector_test',
      DATABASE_SSL:'false', PORT:'18081', AION_AUTH_MODE:'required', AION_AUTH_PROVIDER:'api-key',
      AION_GATEWAY_API_KEYS:JSON.stringify([{token:'fixture-only-token',...principal}]),
      AION_CONNECTOR_GATEWAY_ENABLED:'true', AION_CONNECTOR_PRINCIPAL_IDS:principal.principalId,
    });
    const logger={debug(){},info(){},warn(){},error(){}};
    let port=18081;
    const boot=async()=>{const profile={...config,port}; cp=buildControlPlane(profile,[]); server=createServer(profile,cp,logger); await server.listen();};
    await boot();
    const base='/v1/connectors/paperclip/ops-1';
    const call=async(path, method='GET',body,tenantId=tenant,token='fixture-only-token')=>{
      const res=await fetch('http://127.0.0.1:'+port+path,{
        method,headers:{connection:'close','content-type':'application/json','x-aion-tenant-id':tenantId,...(token?{authorization:'Bearer '+token}:{})},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),
      });
      return {status:res.status,body:await res.json()};
    };
    const intent={externalRef:'issue:43',capability:'code.review'};
    assert.equal((await call(base+'/intents','POST',intent,tenant,'')).status,401);
    assert.equal((await call(base+'/intents','POST',intent,'fixture-other')).status,403);
    assert.equal((await call(base+'/intents','POST',{...intent,actorId:agent.actorId})).status,400);
    assert.equal((await call('/v1/commands','POST',{})).status,403);
    assert.equal((await call('/v1/executions/'+execution.executionId)).status,403);
    const submissions=await Promise.all(Array.from({length:8},()=>call(base+'/intents','POST',intent)));
    assert.equal(submissions.filter(r=>r.status===202).length,1);
    assert.equal(submissions.filter(r=>r.status===200).length,7);
    const requestId=submissions[0].body.receipt.requestId;
    for(const r of submissions){
      assert.equal(r.body.receipt.requestId,requestId);
      assert.equal(r.body.receipt.dispatch,'disabled');
      assert.equal(r.body.receipt.state,'received');
    }
    assert.deepEqual((await call(base+'/references/issue%3A42')).body,{reference:{
      externalRef:'issue:42',runId:run.runId,executionId:execution.executionId}});
    await server.close(); await cp.close(); server=undefined; cp=undefined;
    port=18082; // fresh origin: no pooled socket from the stopped Runtime
    await boot();
    const replay=await call(base+'/intents','POST',intent);
    assert.equal(replay.status,200); assert.equal(replay.body.receipt.requestId,requestId);
    const lookup=await call(base+'/intents/issue%3A43');
    assert.equal(lookup.status,200); assert.equal(lookup.body.receipt.requestId,requestId);
    assert.equal((await admin.pool.query('SELECT count(*)::int AS n FROM connector_intent_receipts')).rows[0].n,1);
    assert.equal((await admin.pool.query('SELECT count(*)::int AS n FROM runs')).rows[0].n,1);
    assert.equal((await admin.pool.query('SELECT count(*)::int AS n FROM executions')).rows[0].n,1);
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET permissions=ARRAY['reference.read'],capabilities='{}',version=2");
    assert.equal((await runWithTenant(tenant,submit)).ok,false);
    assert.equal((await runWithTenant(tenant,read)).ok,true);
    assert.equal((await call(base+'/intents','POST',intent)).status,403);
    assert.equal((await call(base+'/intents/issue%3A43')).status,200);
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET status='revoked',version=3");
    assert.equal((await runWithTenant(tenant,read)).ok,false);
    assert.equal((await runWithTenant(tenant,submit)).ok,false);
    assert.equal((await call(base+'/intents/issue%3A43')).status,403);
    assert.equal((await call(base+'/references/issue%3A42')).status,403);
    // Creating a new Runtime object cannot resurrect a revoked DB binding.
    const fresh = new RuntimeConnectorRegistry({authMode:'required',bindings:app.connectorBindings,actors:app.actors,links:app.interoperabilityLinks});
    assert.equal((await runWithTenant(tenant,()=>fresh.readReference(principal,'paperclip','ops-1','issue:42'))).ok,false);
  } finally {
    if(server) await server.close();
    if(cp) await cp.close();
    if(app) await app.close();
    await admin.close();
  }
});
