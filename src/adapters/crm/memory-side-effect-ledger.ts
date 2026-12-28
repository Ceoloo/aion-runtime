/** The ledger's rules in memory, for unit tests. PostgreSQL is covered by proof:single-write. */
import type { ExternalSideEffect } from '@aion/core';
import { isUncertain, type SideEffectLedger } from './side-effect-ledger.js';

export class MemorySideEffectLedger implements SideEffectLedger {
  readonly rows = new Map<string, ExternalSideEffect>();
  private readonly at = (e: { tenantId: string; idempotencyKey: string }) => JSON.stringify([e.tenantId, e.idempotencyKey]);

  async getByIdempotencyKey(idempotencyKey: string, tenantId: string) {
    return this.rows.get(this.at({ tenantId, idempotencyKey }));
  }

  async saveOnce(effect: ExternalSideEffect) {
    const held = this.rows.get(this.at(effect));
    if (!held) this.rows.set(this.at(effect), effect);
    return { effect: held ?? effect, inserted: !held };
  }

  async claim(effect: ExternalSideEffect) {
    const held = this.rows.get(this.at(effect));
    if (held && (held.status !== 'failed' || isUncertain(held))) return { effect: held, claimed: false };
    const claim = { ...effect, status: 'pending' as const, sideEffectId: held?.sideEffectId ?? effect.sideEffectId };
    this.rows.set(this.at(effect), claim);
    return { effect: claim, claimed: true };
  }

  async settle(effect: ExternalSideEffect) {
    const held = this.rows.get(this.at(effect));
    if (held?.status !== 'pending' || held.sideEffectId !== effect.sideEffectId || held.executionId !== effect.executionId) {
      throw new Error('the external write has no open claim to settle');
    }
    this.rows.set(this.at(effect), effect);
    return effect;
  }
}
