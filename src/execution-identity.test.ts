/** Which execution id work runs under, and which records it may attach to. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHumanActor, newApprovalId, newCommandId, newCorrelationId, newExecutionId, newRequestId, newRunId } from '@aion/core';
import type { ApprovalRequest, ExecutionObject, Run } from '@aion/core';
import { ConcurrencyError } from '@aion/data';
import type { ControlPlane } from './control-plane.js';
import { claimParkedExecution, mayAttachTo } from './execution-identity.js';

function setup() {
  const rows = new Map<string, ExecutionObject>();
  const runs = new Map<string, Run>();
  const cp = {
    dataLayer: {
      runs: { get: async (id: string) => runs.get(id) },
      executions: {
        get: async (id: string) => rows.get(id),
        getByRunId: async (id: string) => [...rows.values()].find((e) => e.runId === id),
        save: async (e: ExecutionObject) => {
          const held = rows.get(e.executionId);
          if (held && held.runId !== e.runId) throw new ConcurrencyError('held');
          rows.set(e.executionId, e);
        },
      },
    },
  } as unknown as ControlPlane;
  const actor = createHumanActor({ name: 'H', permissions: [] });
  const park = (executionId = newExecutionId()) => {
    const at = new Date().toISOString();
    const run = {
      runId: newRunId(), requestId: newRequestId(), commandId: newCommandId(), actorId: actor.actorId,
      state: 'awaiting_approval', correlationId: newCorrelationId(), createdAt: at, updatedAt: at,
    } as Run;
    runs.set(run.runId, run);
    return {
      approvalId: newApprovalId(), runId: run.runId, tenantId: 'tenant-a', status: 'pending',
      command: { actor, executionId },
    } as unknown as ApprovalRequest;
  };
  return { cp, rows, park };
}

test('approved work takes its record before anything is dispatched', async () => {
  const { cp, rows, park } = setup();
  const approval = park();
  assert.equal(await claimParkedExecution(cp, approval), true);
  const row = rows.get(approval.command.executionId!);
  assert.equal(row?.runId, approval.runId);
  assert.equal(row?.tenantId, 'tenant-a');
  assert.equal(row?.status, 'awaiting_approval');
  assert.equal(await claimParkedExecution(cp, approval), true, 'its own record is not a conflict');
});

test('approved work whose id is another run’s record is refused and leaves it alone', async () => {
  const { cp, rows, park } = setup();
  const owner = park();
  await claimParkedExecution(cp, owner);
  const before = structuredClone(rows.get(owner.command.executionId!));
  assert.equal(await claimParkedExecution(cp, park(owner.command.executionId!)), false);
  assert.deepEqual(rows.get(owner.command.executionId!), before);
});

test('work attaches only to records of its own tenant', async () => {
  const { cp, park } = setup();
  const approval = park();
  await claimParkedExecution(cp, approval);
  const own = approval.command.executionId;
  assert.equal(await mayAttachTo(cp, 'tenant-a', own, undefined), true);
  assert.equal(await mayAttachTo(cp, 'tenant-a'), true);
  assert.equal(await mayAttachTo(cp, 'tenant-b', own), false);
  assert.equal(await mayAttachTo(cp, undefined, own), false);
  assert.equal(await mayAttachTo(cp, 'tenant-a', own, newExecutionId()), false, 'unknown record');
  assert.equal(await mayAttachTo(cp, 'tenant-a', 'not an id'), false);
});
