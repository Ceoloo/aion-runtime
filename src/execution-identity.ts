/**
 * Execution ids are minted by Runtime. What a caller may still name is the
 * record its work hangs under, and only one of its own tenant's.
 */
import { ExecutionId, type ApprovalRequest } from '@aion/core';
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
 * Does approved work own an execution record? Runtime writes one when it parks
 * the work, under an id it minted. Work parked before that can name another
 * run's record, or have none: it is refused rather than given one here, because
 * a write at this point could replace what a concurrent decision just recorded.
 */
export async function ownsParkedExecution(
  cp: ControlPlane,
  approval: ApprovalRequest,
): Promise<boolean> {
  const { executionId } = approval.command;
  if (!executionId || approval.status !== 'pending') return true;
  const held = await cp.dataLayer.executions.getByRunId(approval.runId);
  return held?.executionId === executionId;
}
