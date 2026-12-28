/**
 * The external write ledger: record first, then send.
 *
 * A write is claimed under its idempotency key before the provider is called
 * and settled with what is known afterwards. The unique index on (tenant_id,
 * idempotency_key) decides between concurrent callers, in any process, so one
 * intended write is sent at most once. A claim that is never settled, because
 * the process died or the database was gone, stays `pending`: nobody knows
 * whether the provider applied it, so it is not sent again.
 */
import type { ExternalSideEffect } from '@aion/core';
import {
  PostgresExternalSideEffectRepository,
  externalSideEffectToColumns,
  rowToExternalSideEffect,
  withTransaction,
  type DataLayer,
  type Queryable,
} from '@aion/data';
import { AMBIGUOUS_WRITE_ERROR_CODES } from './types.js';

type ExternalSideEffectRow = Parameters<typeof rowToExternalSideEffect>[0];

export interface SideEffectLedger {
  getByIdempotencyKey(key: string, tenantId: string): Promise<ExternalSideEffect | undefined>;
  /** Reads only: record the outcome once. Writes go through claim and settle. */
  saveOnce(effect: ExternalSideEffect): Promise<{ effect: ExternalSideEffect; inserted: boolean }>;
  /**
   * Take the key for one attempt. Succeeds when nobody holds it, or when the
   * last attempt was clearly rejected. Otherwise returns the row that holds it.
   */
  claim(effect: ExternalSideEffect): Promise<{ effect: ExternalSideEffect; claimed: boolean }>;
  /** Record what became of a claimed write. Throws when the claim is not open. */
  settle(effect: ExternalSideEffect): Promise<ExternalSideEffect>;
}

/** True when the provider may have applied the write although it did not succeed. */
export function isUncertain(effect: ExternalSideEffect): boolean {
  if (effect.status === 'pending') return true;
  return (
    effect.status === 'failed' &&
    (effect.metadata?.['ambiguousWrite'] === true || AMBIGUOUS_WRITE_ERROR_CODES.has(effect.errorCode ?? ''))
  );
}

export class PostgresSideEffectLedger implements SideEffectLedger {
  constructor(private readonly dataLayer: Pick<DataLayer, 'pool' | 'externalSideEffects'>) {}

  getByIdempotencyKey(key: string, tenantId: string) {
    return this.dataLayer.externalSideEffects.getByIdempotencyKey(key, tenantId);
  }

  saveOnce(effect: ExternalSideEffect) {
    return this.dataLayer.externalSideEffects.saveOnce(effect);
  }

  claim(effect: ExternalSideEffect): Promise<{ effect: ExternalSideEffect; claimed: boolean }> {
    const c = externalSideEffectToColumns(effect);
    return this.inTenant(effect.tenantId, async (tx) => {
      const { rows } = await tx.query<ExternalSideEffectRow>(
        `INSERT INTO external_side_effects AS held (
           side_effect_id, execution_id, tenant_id, service_key, idempotency_key,
           requested_action, approval_id, performed_at, status, provider, metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10::jsonb)
         ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET
           execution_id = EXCLUDED.execution_id,
           service_key = EXCLUDED.service_key,
           requested_action = EXCLUDED.requested_action,
           approval_id = EXCLUDED.approval_id,
           performed_at = EXCLUDED.performed_at,
           status = 'pending',
           provider = EXCLUDED.provider,
           error_code = NULL,
           error_message = NULL,
           metadata = EXCLUDED.metadata
         WHERE held.status = 'failed'
           AND held.metadata->>'ambiguousWrite' IS DISTINCT FROM 'true'
           AND NOT (coalesce(held.error_code, '') = ANY($11::text[]))
         RETURNING *`,
        [
          c.side_effect_id, c.execution_id, c.tenant_id, c.service_key, c.idempotency_key,
          c.requested_action, c.approval_id, c.performed_at, c.provider, c.metadata,
          [...AMBIGUOUS_WRITE_ERROR_CODES],
        ],
      );
      if (rows[0]) return { effect: rowToExternalSideEffect(rows[0]), claimed: true };
      const held = await new PostgresExternalSideEffectRepository(tx).getByIdempotencyKey(
        effect.idempotencyKey,
        effect.tenantId,
      );
      if (!held) throw new Error('the external write could not be claimed');
      return { effect: held, claimed: false };
    });
  }

  settle(effect: ExternalSideEffect): Promise<ExternalSideEffect> {
    const c = externalSideEffectToColumns(effect);
    return this.inTenant(effect.tenantId, async (tx) => {
      const { rows } = await tx.query<ExternalSideEffectRow>(
        `UPDATE external_side_effects SET
           external_resource_id = $4, external_request_id = $5, performed_at = $6,
           result_hash = $7, status = $8, error_code = $9, error_message = $10, metadata = $11::jsonb
         WHERE side_effect_id = $1 AND execution_id = $2 AND tenant_id = $3 AND status = 'pending'
         RETURNING *`,
        [
          c.side_effect_id, c.execution_id, c.tenant_id, c.external_resource_id, c.external_request_id,
          c.performed_at, c.result_hash, c.status, c.error_code, c.error_message, c.metadata,
        ],
      );
      if (!rows[0]) throw new Error('the external write has no open claim to settle');
      return rowToExternalSideEffect(rows[0]);
    });
  }

  /** Binds the tenant for this transaction, as Data does for its own queries. */
  private inTenant<T>(tenantId: string, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return withTransaction(this.dataLayer.pool, async (tx) => {
      await tx.query("SELECT set_config('aion.tenant_id', $1, true)", [tenantId]);
      return fn(tx);
    });
  }
}
