/**
 * The catalog's approvalRequired flag, applied where every submission passes:
 * commands by service or by capability, mission steps and their continuations.
 */
import {
  Orchestrator,
  type CommandInput,
  type OrchestrationResult,
  type OrchestratorDeps,
} from '@aion/core';
import type { DataLayer } from '@aion/data';

export class CatalogGatedOrchestrator extends Orchestrator {
  constructor(
    deps: OrchestratorDeps,
    private readonly services: Pick<DataLayer['services'], 'list'>,
  ) {
    super(deps);
  }

  override async submit(input: CommandInput): Promise<OrchestrationResult> {
    // The active versions decide. When there is none, a withdrawn service keeps
    // its gate: taking it out of service must not make its capability freer.
    const offered = (await this.services.list('all')).filter((s) => s.capability === input.capability);
    const active = offered.filter((s) => s.status === 'active');
    const gated = (active.length > 0 ? active : offered).some((s) => s.approvalRequired);
    // Whatever the metadata said before (a caller, or an earlier mission step),
    // the catalog's answer for this capability is the one policy sees.
    const { approvalRequired: _stated, ...metadata } = input.metadata ?? {};
    return super.submit({
      ...input,
      metadata: gated ? { ...metadata, approvalRequired: true } : metadata,
    });
  }
}
