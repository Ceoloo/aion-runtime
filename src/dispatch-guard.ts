/**
 * Does the authority behind a command still stand?
 *
 * A command keeps the actor, and any autonomy grant, it was submitted with.
 * Core asks this guard before it opens a human gate, when a human approves, and
 * right before every dispatch (mission steps included); the answer comes from
 * the stored actor and grant as they are now. It can only refuse work.
 */
import {
  actionTierAllows,
  actionTierFromAutonomy,
  registryAllowsExecution,
  requiredActionTierForCapability,
  type ActionTier,
  type Actor,
  type Capability,
  type AutonomyGrant,
  type DispatchGuard,
  type DispatchRefusal,
  type PolicyEngine,
} from '@aion/core';
import type { DataLayer } from '@aion/data';
import { withoutRuntimeOnlyMetadata } from './autonomy-authority.js';

/**
 * The tier rule authorization applies to a single command: declared, or Observe
 * at autonomy L0. Missions submit their steps without that authorization, so for
 * them this is the only place it is asked.
 */
function tierPermits(actor: Actor, capability: Capability): boolean {
  if (actor.actorType !== 'agent') return true;
  const tier: ActionTier | undefined =
    actor.actionTier ?? (actor.autonomyLevel === 'L0' ? actionTierFromAutonomy(actor.autonomyLevel) : undefined);
  return tier === undefined || actionTierAllows(tier, requiredActionTierForCapability(String(capability)));
}

export function createDispatchGuard(deps: {
  actors: Pick<DataLayer['actors'], 'get'>;
  autonomyGrants: Pick<DataLayer['autonomyGrants'], 'get'>;
  policyEngine: PolicyEngine;
}): DispatchGuard {
  const refuse = (code: string, reason: string): DispatchRefusal => ({ code, reason });

  return {
    async check(command, { gated }) {
      const actor = await deps.actors.get(command.actor.actorId);
      if (!actor) return refuse('actor_not_registered', 'the requesting actor is no longer registered');
      if (actor.actorType === 'agent') {
        if (!registryAllowsExecution(actor)) {
          return refuse('agent_revoked', `the requesting agent is ${actor.revocationState}`);
        }
        const requestedIn = command.actor.actorType === 'agent' ? command.actor.tenantId : undefined;
        if (actor.tenantId !== requestedIn) {
          return refuse('agent_tenant_changed', 'the requesting agent now belongs to another tenant');
        }
        if (!tierPermits(actor, command.capability)) {
          return refuse('action_tier_denied', 'the action tier of the requesting agent does not allow this action');
        }
      }

      const asOfNow = { ...command, actor, metadata: withoutRuntimeOnlyMetadata(command.metadata) };
      const { decision } = deps.policyEngine.evaluate(asOfNow);
      if (decision === 'DENY') {
        return refuse('permission_withdrawn', 'the requesting actor may no longer perform this action');
      }
      if (decision === 'ALLOW' || gated) return undefined;

      // Only an autonomy grant let this through without a human: it must still hold.
      const used = command.metadata['autonomyGrant'] as AutonomyGrant | undefined;
      const autonomyGrant = used && (await deps.autonomyGrants.get(used.grantId));
      const waived = deps.policyEngine.evaluate({
        ...asOfNow,
        metadata: { ...asOfNow.metadata, ...(autonomyGrant ? { autonomyGrant } : {}) },
      });
      return waived.decision === 'ALLOW'
        ? undefined
        : refuse('autonomy_withdrawn', 'the autonomy grant was withdrawn; submit again for human approval');
    },
  };
}
