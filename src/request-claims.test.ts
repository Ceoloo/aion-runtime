/** What the gateway answers when the database says a request already has a run. */
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import {
  capability, createHumanActor, newCommandId, newCorrelationId, newRequestId, newRunId, type Run,
} from '@aion/core';
import type { ControlPlane } from './control-plane.js';
import { handleGatewayRequest } from './gateway.js';
import { Logger } from './logger.js';
import { RequestIdInUseError } from './request-claims.js';

const logger = new Logger({ service: 't', environment: 'test', gitSha: 't', serviceVersion: '0' }, 'error');
const CAP = capability('crm.task.create');
const actor = createHumanActor({ name: 'H', permissions: [CAP] });
const now = new Date().toISOString();
const runIn = (state: Run['state'], actorId = actor.actorId, requestId = newRequestId()): Run =>
  ({
    runId: newRunId(), requestId, commandId: newCommandId(), actorId, state,
    correlationId: newCorrelationId(), createdAt: now, updatedAt: now,
  }) as Run;

/** `found`: what the first lookup sees. `taken`: the run another process stored meanwhile. */
function plane({ found, taken }: { found?: Run; taken?: Run }) {
  const calls = { submit: 0, mission: 0, saved: 0, lookups: [] as string[] };
  const lose = () => {
    if (taken) throw new RequestIdInUseError(taken);
    throw new Error('unexpected call');
  };
  const cp = {
    dataLayer: {
      actors: { get: async () => actor, save: async () => undefined },
      runs: { getByRequestId: async (id: string) => (calls.lookups.push(id), found) },
      executions: { getByRunId: async () => undefined },
      approvals: { get: async () => undefined },
      services: { getByKey: async () => undefined },
      autonomyGrants: { getActive: async () => undefined },
      missions: { get: async () => undefined, save: async () => void (calls.saved += 1) },
      workflows: { get: async () => undefined, save: async () => undefined },
    },
    orchestrator: { submit: async () => ((calls.submit += 1), lose()) },
    missionOrchestrator: { run: async () => ((calls.mission += 1), lose()) },
    policyEngine: { authorize: () => ({ decision: 'ALLOW', reason: 't' }) },
    routingOverrides: new Map(),
    auth: { mode: 'open', apiKeys: [] },
  } as unknown as ControlPlane;
  const post = async (path: string, body: unknown) => {
    const req = {
      headers: {},
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(body));
      },
    } as unknown as IncomingMessage;
    const res = await handleGatewayRequest('POST', path, req, cp, logger);
    return { status: res!.status, body: res!.body as Record<string, any> };
  };
  return { calls, post };
}
const command = (requestId: string) => ({ name: 'x', actor, capability: CAP, requestId, payload: {} });
const mission = {
  actor,
  requestIdPrefix: 'launch-1',
  mission: { name: 'M', owner: 'o', objective: 'x' },
  workflow: { name: 'W', steps: [{ name: 's', capability: CAP, riskLevel: 'R1' }] },
};

test('losing a request to another process answers with that run instead of doing the work', async () => {
  const taken = runIn('executing');
  const { post, calls } = plane({ taken });
  const r = await post('/v1/commands', command(taken.requestId));
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body['status'], 'in_progress');
  assert.equal(r.body['idempotentReplay'], true);
  assert.equal(r.body['run'].runId, taken.runId);
  assert.equal(calls.submit, 1);
});

for (const [state, status, http] of [
  ['created', 'in_progress', 202],
  ['evaluating', 'in_progress', 202],
  ['approved', 'in_progress', 202],
  ['executing', 'in_progress', 202],
  ['awaiting_approval', 'awaiting_approval', 202],
  ['completed', 'completed', 200],
  ['failed', 'failed', 200],
  ['cancelled', 'cancelled', 200],
  ['denied', 'denied', 403],
] as [Run['state'], string, number][]) {
  test(`a repeated request whose run is ${state} is answered ${status}`, async () => {
    const found = runIn(state);
    const { post, calls } = plane({ found });
    const r = await post('/v1/commands', command(found.requestId));
    assert.equal(r.body['status'], status);
    assert.equal(r.status, http);
    assert.equal(calls.submit, 0);
  });
}

test('a mission launched twice under one prefix is refused before anything is stored', async () => {
  const { post, calls } = plane({ found: runIn('completed') });
  const r = await post('/v1/missions/run', mission);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.deepEqual(calls.lookups, ['req_launch-1:step:0']);
  assert.equal(calls.saved + calls.mission, 0);
});

test('a mission that loses its step to another process is refused, not failed', async () => {
  const { post, calls } = plane({ taken: runIn('executing') });
  const r = await post('/v1/missions/run', mission);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match(JSON.stringify(r.body), /request_id_in_use/);
  assert.equal(calls.mission, 1);
});
