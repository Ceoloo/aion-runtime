import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadConfig} from '../config.js';
import {GovernedConnectorGateway,handleConnectorRoute,isConnectorRoute} from './connector-gateway.js';
import type {RuntimeConnectorRegistry} from './connector-registry.js';

const base={AION_ENVIRONMENT:'local',DATABASE_URL:'postgresql://aion_app:p@127.0.0.1:5432/aion_connector_test',
  DATABASE_SSL:'false',AION_AUTH_MODE:'required',AION_AUTH_PROVIDER:'api-key',
  AION_GATEWAY_API_KEYS:JSON.stringify([{token:'synthetic-test-key',principalId:'fixture-ian',actorId:'act_fixture',
    kind:'agent-worker',tenantIds:['fixture-tenant'],roles:['invoke']}])};
const enabled={...base,AION_CONNECTOR_GATEWAY_ENABLED:'true',AION_CONNECTOR_PRINCIPAL_IDS:'fixture-ian'};
test('connector gateway off by default; only confined disposable local profile can enable',()=>{
  assert.equal(loadConfig(base).connectorGateway,undefined);
  assert.deepEqual(loadConfig(enabled).connectorGateway,{enabled:true,principalIds:['fixture-ian']});
  for(const patch of [{AION_ENVIRONMENT:'production'},{DATABASE_URL:'postgresql://aion_app:p@127.0.0.1/live'},
    {DATABASE_URL:'postgresql://postgres:p@127.0.0.1/aion_connector_test'},
    {DATABASE_URL:'postgresql://aion_app:p@other/aion_connector_test'},
    {AION_CONNECTOR_PRINCIPAL_IDS:''},{AION_CONNECTOR_PRINCIPAL_IDS:'other'},{RUN_SMOKE_ON_BOOT:'true'}]){
    assert.throws(()=>loadConfig({...enabled,...patch}));
  }
  assert.throws(()=>loadConfig({...enabled,AION_GATEWAY_API_KEYS:base.AION_GATEWAY_API_KEYS.replace('"invoke"','"operator"')}));
  assert.deepEqual(loadConfig({...enabled,AION_CONNECTOR_GATEWAY_ENABLED:'false'}).connectorGateway,{enabled:false,principalIds:['fixture-ian']});
});
test('unsupported and spoofed inputs cannot access receipt storage',async()=>{
  let admissions=0,stores=0;
  const registry={admit:async()=>{admissions++;return {ok:false,status:403,code:'connector_denied'};}} as unknown as RuntimeConnectorRegistry;
  const gateway=new GovernedConnectorGateway(registry,{acceptOnce:async()=>{stores++;},getReceipt:async()=>{stores++;}});
  for(const body of [{externalRef:'ref:1',capability:'code.review',actorId:'spoof'},
    {externalRef:'ref:1',capability:'code.review',dispatch:true},{externalRef:'../unsafe',capability:'code.review'},null]){
    assert.equal((await gateway.submit(null,'paperclip','ops-1',body)).status,400);
  }
  assert.equal(admissions,0);
  assert.equal((await gateway.submit(null,'paperclip','ops-1',{externalRef:'ref:1',capability:'code.review'})).status,403);
  assert.equal(admissions,1); assert.equal(stores,0);
  const route='/v1/connectors/paperclip/ops-1/intents';
  assert.equal(isConnectorRoute(route),true);
  assert.equal(isConnectorRoute('/v1/connectors-fake'),false);
  assert.equal((await handleConnectorRoute('DELETE',route,gateway,null,async()=>{throw Error('unexpected');})).status,405);
  assert.equal((await handleConnectorRoute('GET',route+'/%ZZ',gateway,null,async()=>undefined)).status,400);
  assert.equal((await handleConnectorRoute('POST',route+'?debug=true',gateway,null,async()=>undefined)).status,400);
});
