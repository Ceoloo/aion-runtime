/**
 * Execution ids are minted by Runtime. What a caller may still name is the
 * record its work hangs under, and only one of its own tenant's.
 */
import { createExecutionObject, ExecutionId, type ApprovalRequest } from '@aion/core';
import { isDataError } from '@aion/data';
import type { ControlPlane } from './control-plane.js';

/**
 * May this tenant's work name these executions as parent or root? An unknown id
 * and another tenant's id get the same answer.
 */
export async function mayAttachTo(
  cp: ControlPlane,
  tenantId: string | undefined,
  ...ids: unknown[]
): Promise<boolean> {
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    const parsed = ExecutionId.safeParse(id);
    const record = parsed.success ? await cp.dataLayer.executions.get(parsed.data) : undefined;
    if (!record || record.tenantId !== tenantId) return false;
  }
  return true;
}

/**
 * Makes sure approved work owns its execution record before anything is
 * dispatched. Work parked before Runtime minted every id can carry one that
 * belongs to another run: Data refuses that save here, not after the write.
 */
export async function claimParkedExecution(
  cp: ControlPlane,
  approval: ApprovalRequest,
): Promise<boolean> {
  const { executionId, parentExecutionId, rootExecutionId, actor } = approval.command;
  if (!executionId || approval.status !== 'pending') return true;
  const held = await cp.dataLayer.executions.getByRunId(approval.runId);
  if (held) return held.executionId === executionId;
  const run = await cp.dataLayer.runs.get(approval.runId);
  if (!run) return true; // resume reports the missing run
  try {
    await cp.dataLayer.executions.save(
      createExecutionObject({
        run,
        ...(actor.actorType === 'agent' ? { agent: actor } : {}),
        executionId,
        parentExecutionId,
        rootExecutionId,
        tenantId: approval.tenantId,
      }),
    );
    return true;
  } catch (err) {
    if (isDataError(err)) return false;
    throw err;
  }
}
