/**
 * Controlled Core-lifecycle self-check (aion-infra §45 smoke test).
 *
 * Runs ONE low-risk (R0), non-destructive command through the real orchestrator
 * against durable Postgres and asserts it completes. This proves the deployed
 * stack can execute a governed Core lifecycle end-to-end — command → policy →
 * execution → result → events/telemetry persisted — without touching anything
 * external or destructive (§45: "Do not trigger external communications or
 * destructive actions"). Test data is identifiable (actor/mission names carry a
 * clear marker) and lives only in the events/telemetry logs.
 */
import { createAgentActor, createExecutionObject, createRootAuthority, type AgentActor } from '@aion/core';
import type { ControlPlane } from './control-plane.js';
import { SMOKE_CAPABILITY } from './control-plane.js';
import { runWithTenant } from './tenant-context.js';

export interface SmokeResult {
  ok: boolean;
  runId?: string;
  status: string;
  detail?: string;
}

const SMOKE_TENANT = 'aion-platform';

export async function runSmoke(cp: ControlPlane): Promise<SmokeResult> {
  // Outside a request there is no tenant; bind the smoke agent's own so its
  // execution row passes tenant RLS (aion-data 0010).
  return runWithTenant(SMOKE_TENANT, () => runSmokeInTenant(cp));
}

/** A complete registry record, as for any agent that does execute-tier work. */
export function smokeAgent(): AgentActor {
  const agent = createAgentActor({
    name: 'InfraSmokeAgent',
    purpose: 'Phase 3 deployability self-check — non-destructive.',
    owner: 'aion-infra',
    domain: 'infra',
    role: 'smoke',
    tenantId: SMOKE_TENANT,
    permissions: [SMOKE_CAPABILITY],
    maxRiskLevel: 'R1',
    autonomyLevel: 'L1',
    actionTier: 'execute',
    policyVersion: 'infra-smoke@1',
    executionEvidence: 'executions',
    revocationState: 'active',
  });
  return {
    ...agent,
    delegatedAuthority: createRootAuthority({
      subject: { kind: 'operator', ref: 'aion-infra' },
      tenantId: SMOKE_TENANT,
      grantReason: 'boot self-check',
      capabilities: [SMOKE_CAPABILITY],
      dataScopes: [],
    }),
  };
}

async function runSmokeInTenant(cp: ControlPlane): Promise<SmokeResult> {
  const actor = smokeAgent();

  // Every governed action is attributable to a registered actor (no ambient
  // authority — aion-docs/architecture/security-model.md); runs.actor_id is a
  // foreign key to actors, so the identity must be persisted first.
  await cp.dataLayer.actors.save(actor);

  const result = await cp.orchestrator.submit({
    name: 'infra-smoke-check',
    actor,
    capability: SMOKE_CAPABILITY,
    metadata: { source: 'aion-infra', kind: 'deployability-smoke' },
  });

  // Persist the canonical Execution Object (gateway path does the same).
  const execution = createExecutionObject({ run: result.run, agent: actor, result: result.result });
  await cp.dataLayer.executions.save(execution);

  const ok = result.status === 'completed';
  return {
    ok,
    runId: result.run.runId,
    status: result.status,
    detail: ok ? undefined : `expected completed, got ${result.status}`,
  };
}
