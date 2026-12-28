/**
 * Observable synthetic CRM provider for scripts/runtime-local-authority-proof.sh.
 *
 * Preloaded (`node --import`) into the unmodified Runtime entrypoint. It wraps the
 * in-process fake backend and the adapters so that every dispatch is appended to a
 * file OUTSIDE the Runtime process. That file survives a SIGKILL, so "zero
 * dispatches" is read from the receiving side and never from Runtime's own ledger.
 *
 * A call takes a little time, and a repeated write is counted as a second write
 * instead of being served from the fake's replay cache. It opens no socket and
 * refuses to load outside a fake-backend proof.
 */
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const log = process.env.AUTHORITY_PROOF_DISPATCH_LOG;
if (process.env.AION_PROOF !== '1' || process.env.GHL_BACKEND !== 'fake' || !log) {
  throw new Error('authority-proof-provider loads only in a fake-backend proof (AION_PROOF=1, GHL_BACKEND=fake)');
}

const { FakeGhlBackend } = await import('../../dist/adapters/ghl/fake-ghl-backend.js');
const { GhlAdapter } = await import('../../dist/adapters/ghl/ghl-adapter.js');
const { MockExecutionAdapter } = await import('@aion/core');

const LATENCY_MS = 40;
const record = (entry) => appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const tagOf = (payload) => (typeof payload?.proofTag === 'string' ? payload.proofTag : 'untagged');

for (const Adapter of [GhlAdapter, MockExecutionAdapter]) {
  const execute = Adapter.prototype.execute;
  Adapter.prototype.execute = function (request) {
    record({ kind: 'adapter', adapter: this.name, capability: request.capability, tag: tagOf(request.command?.payload) });
    return execute.call(this, request);
  };
}

const applyEffect = FakeGhlBackend.prototype.execute;
FakeGhlBackend.prototype.execute = async function (request) {
  const { action, tenantId, payload } = request;
  const tag = tagOf(payload);
  const call = { action, tenantId, tag };
  record({ kind: 'provider', ...call, payload });
  await sleep(LATENCY_MS);
  // A fresh key bypasses the fake's replay cache.
  const result = await applyEffect.call(this, { ...request, idempotencyKey: randomUUID() });
  if (result.ok) record({ kind: 'effect', ...call, externalResourceId: result.externalResourceId });
  switch (payload.proofMode) {
    case 'timeout-after-effect':
      return { ok: false, errorCode: 'GHL_AMBIGUOUS_TIMEOUT', errorMessage: 'ghl_ambiguous_timeout status=504', retryable: false };
    case 'crash-after-effect':
      process.kill(process.pid, 'SIGKILL');
      return new Promise(() => {});
    default:
      return result;
  }
};
