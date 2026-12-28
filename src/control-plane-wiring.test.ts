/** The control plane Runtime really starts with, not a stand-in: are its guards connected? */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Command, capability, createAgentActor, newCommandId, newRequestId, registryCompleteness,
  type AgentActor, type DispatchGuard, type RunRepository,
} from '@aion/core';
import { loadConfig } from './config.js';
import { buildControlPlane } from './control-plane.js';
import { RequestClaimingRunRepository } from './request-claims.js';
import { smokeAgent } from './smoke.js';

const NOTE = capability('crm.note.create');
const DATABASE_URL = 'postgresql://unused@127.0.0.1:1/unused';
const KEYS = JSON.stringify([
  { token: 'wiring-test-token-000', principalId: 'p', kind: 'operator', actorId: 'act_p', tenantIds: ['t'], roles: ['invoke'] },
]);
const incomplete = createAgentActor({
  name: 'A', purpose: 'p', owner: 'o', domain: 'revenue', role: 'copilot', tenantId: 't',
  permissions: [NOTE], autonomyLevel: 'L2',
});

async function wired<T>(mode: 'required' | 'open', fn: (deps: { dispatchGuard: DispatchGuard; runRepository: RunRepository }, setAgent: (a: AgentActor) => void) => Promise<T>) {
  const cp = buildControlPlane(
    loadConfig({ DATABASE_URL, AION_AUTH_MODE: mode, ...(mode === 'required' ? { AION_GATEWAY_API_KEYS: KEYS } : {}) }),
  );
  let agent: AgentActor = incomplete;
  cp.dataLayer.actors.get = async () => agent;
  try {
    return await fn((cp.orchestrator as unknown as { deps: never }).deps, (a) => void (agent = a));
  } finally {
    await cp.close();
  }
}
const ask = (guard: DispatchGuard, actor: AgentActor) =>
  guard.check(
    Command.parse({
      commandId: newCommandId(), requestId: newRequestId(), name: 'x', actor, capability: NOTE,
      tenantId: 't', createdAt: new Date().toISOString(),
    }),
    { gated: false },
  );

test('with sign-in required, the started Runtime refuses execute-tier work without a complete record', async () => {
  await wired('required', async ({ dispatchGuard }) => {
    assert.equal((await ask(dispatchGuard, incomplete))?.code, 'registry_incomplete');
  });
});

test('in open mode the record is required once an agent has a policy version', async () => {
  await wired('open', async ({ dispatchGuard }, setAgent) => {
    assert.equal(await ask(dispatchGuard, incomplete), undefined);
    const governed = { ...incomplete, policyVersion: '1' };
    setAgent(governed);
    assert.equal((await ask(dispatchGuard, governed))?.code, 'registry_incomplete');
  });
});

test('runs are saved through the store that keeps one run per request', async () => {
  await wired('open', async ({ runRepository }) => {
    assert.ok(runRepository instanceof RequestClaimingRunRepository);
  });
});

test('the boot self-check agent has a complete record', () => {
  assert.deepEqual(registryCompleteness(smokeAgent()).missing, []);
});
