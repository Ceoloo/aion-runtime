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
    const gated = (await this.services.list()).some(
      (s) => s.approvalRequired && s.capability === input.capability,
    );
    // Whatever the metadata said before (a caller, or an earlier mission step),
    // the catalog's answer for this capability is the one policy sees.
    const { approvalRequired: _stated, ...metadata } = input.metadata ?? {};
    return super.submit({
      ...input,
      metadata: gated ? { ...metadata, approvalRequired: true } : metadata,
    });
  }
}
