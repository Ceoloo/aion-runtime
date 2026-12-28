/** Which execution id work runs under, and which records it may attach to. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createExecutionObject, createHumanActor, newApprovalId, newCommandId, newCorrelationId, newExecutionId, newRequestId, newRunId } from '@aion/core';
import type { ApprovalRequest, ExecutionObject, Run } from '@aion/core';
import type { ControlPlane } from './control-plane.js';
import { ownsParkedExecution, mayAttachTo } from './execution-identity.js';

function setup() {
  const rows = new Map<string, ExecutionObject>();
  const cp = {
    dataLayer: {
      executions: {
        get: async (id: string) => rows.get(id),
        getByRunId: async (id: string) => [...rows.values()].find((e) => e.runId === id),
        // Deciding must not write a record: it could replace a concurrent result.
        save: async () => assert.fail('no execution record may be written here'),
      },
    },
  } as unknown as ControlPlane;
  const actor = createHumanActor({ name: 'H', permissions: [] });
  const park = (foreign: { executionId?: ExecutionObject['executionId']; recorded?: boolean } = {}) => {
    const executionId = foreign.executionId ?? newExecutionId();
    const at = new Date().toISOString();
    const run = {
      runId: newRunId(), requestId: newRequestId(), commandId: newCommandId(), actorId: actor.actorId,
      state: 'awaiting_approval', correlationId: newCorrelationId(), createdAt: at, updatedAt: at,
    } as Run;
    if (!foreign.executionId && foreign.recorded !== false) {
      rows.set(executionId, createExecutionObject({ run, executionId, tenantId: 'tenant-a' }));
    }
    return {
      approvalId: newApprovalId(), runId: run.runId, tenantId: 'tenant-a', status: 'pending',
      command: { actor, executionId },
    } as unknown as ApprovalRequest;
  };
  return { cp, rows, park };
}

test('approved work runs under the record Runtime wrote when it parked it', async () => {
  const { cp, rows, park } = setup();
  const approval = park();
  assert.ok(rows.has(approval.command.executionId!));
  assert.equal(await ownsParkedExecution(cp, approval), true);
});

test('approved work without its own record is refused, and nothing is written', async () => {
  const { cp, rows, park } = setup();
  const owner = park();
  const before = structuredClone([...rows]);
  assert.equal(await ownsParkedExecution(cp, park({ executionId: owner.command.executionId! })), false, 'another run’s id');
  assert.equal(await ownsParkedExecution(cp, park({ recorded: false })), false, 'no record at all');
  assert.deepEqual([...rows], before);
});

test('work attaches only to records of its own tenant', async () => {
  const { cp, park } = setup();
  const approval = park();
  const own = approval.command.executionId;
  assert.equal(await mayAttachTo(cp, 'tenant-a', own, undefined), true);
  assert.equal(await mayAttachTo(cp, 'tenant-a'), true);
  assert.equal(await mayAttachTo(cp, 'tenant-b', own), false);
  assert.equal(await mayAttachTo(cp, undefined, own), false);
  assert.equal(await mayAttachTo(cp, 'tenant-a', own, newExecutionId()), false, 'unknown record');
  assert.equal(await mayAttachTo(cp, 'tenant-a', 'not an id'), false);
});
