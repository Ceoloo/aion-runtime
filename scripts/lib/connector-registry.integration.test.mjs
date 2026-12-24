/** Exact Data candidate compatibility on an isolated CI database; never live. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDataLayer, INTEROPERABILITY_SOURCES, CONNECTOR_OPERATIONS } from '@aion/data';
import { createAgentActor, capability, Run, createExecutionObject, newRunId, newRequestId, newCommandId, newCorrelationId } from '@aion/core';
import { RuntimeConnectorRegistry, CONNECTOR_SOURCES, CONNECTOR_ACTIONS } from '../../dist/interop/connector-registry.js';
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
  let app;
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
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET permissions=ARRAY['reference.read'],capabilities='{}',version=2");
    assert.equal((await runWithTenant(tenant,submit)).ok,false);
    assert.equal((await runWithTenant(tenant,read)).ok,true);
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET status='revoked',version=3");
    assert.equal((await runWithTenant(tenant,read)).ok,false);
    assert.equal((await runWithTenant(tenant,submit)).ok,false);
    // Creating a new Runtime object cannot resurrect a revoked DB binding.
    const fresh = new RuntimeConnectorRegistry({authMode:'required',bindings:app.connectorBindings,actors:app.actors,links:app.interoperabilityLinks});
    assert.equal((await runWithTenant(tenant,()=>fresh.readReference(principal,'paperclip','ops-1','issue:42'))).ok,false);
  } finally {
    if(app) await app.close();
    await admin.close();
  }
});
