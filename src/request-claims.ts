/**
 * One request id, one run, across Runtime processes.
 *
 * Core stores a run before it does anything else. The first save of a run takes
 * a database lock on its request id and refuses when another run already has it,
 * so of several processes given the same request one does the work. A unique
 * index would say the same, but older databases can hold repeated ids.
 */
import type { Run, RunRepository } from '@aion/core';
import { PostgresRunRepository, withTransaction, type DataLayer } from '@aion/data';

export class RequestIdInUseError extends Error {
  override readonly name = 'RequestIdInUseError';
  constructor(readonly existing: Run) {
    super(`request "${existing.requestId}" already has run "${existing.runId}"`);
  }
}

export class RequestClaimingRunRepository implements RunRepository {
  constructor(private readonly dataLayer: Pick<DataLayer, 'pool' | 'runs'>) {}

  get(id: Run['runId']) {
    return this.dataLayer.runs.get(id);
  }

  getByRequestId(requestId: string) {
    return this.dataLayer.runs.getByRequestId(requestId);
  }

  list() {
    return this.dataLayer.runs.list();
  }

  async save(run: Run): Promise<void> {
    if (run.state !== 'created') return this.dataLayer.runs.save(run);
    await withTransaction(this.dataLayer.pool, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('aion.request:' || $1, 0))", [run.requestId]);
      const runs = new PostgresRunRepository(tx);
      const existing = await runs.getByRequestId(run.requestId);
      if (existing && existing.runId !== run.runId) throw new RequestIdInUseError(existing);
      await runs.save(run);
    });
  }
}
