# AIO-55: inventory for one approved internal CRM task write

2026-12-27. Inventory only, the first part of the first acceptance item. Nothing was
built, no account was used and no provider was contacted. Items marked *held privately*
are unmet; the detail is not published because this repository is public.

References are to Runtime `2f6245a`, Core `7eca6a2` and Data `66f7f9c` (the default pins).

## What exists

| Seam | Where |
|---|---|
| Route | Runtime `src/gateway.ts:390` `POST /v1/commands`, `:859` `submitCommand`; `:1415` `decideApproval`; `:2724` `listSideEffects` |
| Gateway | the same Runtime process, `src/server.ts` (there is no second gateway) |
| Identity | Runtime `src/auth/authenticate.ts`, `keycloak-gateway.ts`, `resolve-actor.ts`, `decision-identity.ts` |
| Policy hook | Runtime `src/gateway.ts:1032` calls Core `src/policy/policy-engine.ts:271` `authorize`; Core `src/orchestration/orchestrator.ts` calls `:152` `evaluate` |
| Risk map | Runtime `src/control-plane.ts:112`, `crm.task.create` is `R1` |
| Approval store | Core `src/approvals/approval-gate.ts`; Data `src/repositories/postgres-approval-store.ts` |
| Executor | Runtime `src/adapters/ghl/ghl-adapter.ts:48`, selected in `src/control-plane.ts:214` |
| Credential boundary | Runtime `src/adapters/ghl/connection.ts` reads the provider key from the environment of the Runtime process |
| Ledger | Data `executions`, `events`, `external_side_effects`, `telemetry_records` (migrations 0001, 0002, 0008) |

## Provider adapter

**GoHighLevel already supports a CRM task create** and is the default provider:
`src/adapters/ghl/live-ghl-backend.ts:368`. It is the already-supported adapter the issue
asks for.

A Twenty task create also exists (`src/adapters/crm/live-twenty-backend.ts:272`), opt-in
through `CRM_PROVIDER=twenty`. Using it here would be the CRM cutover AIO-55 excludes.
AION's own CRM records (proposed ADR-026, Runtime #90) are a separate, unmerged path.
Which one the pilot targets is a decision for Loo.

Facts that matter for a pilot:

- One provider location per Runtime, whatever the tenant (`connection.ts`).
- The adapter fills in `dueDate` (24 hours ahead) and `completed` after approval, so the
  approver does not see them. AIO-55 wants defaults inside the approved payload.
- Tasks are created but there is no task read, so read-back needs a new provider call.
- `src/adapters/ghl/production-write-eligibility.ts` refuses payloads marked synthetic on
  a live backend unless they target a fixture contact created by the same process. A
  synthetic canary has to be planned around that guard, not by weakening it.

## Acceptance items

"Drafts" are Core #40 and #43: contracts and evaluators, unmerged, with nothing wired in.

| # | Item | Exists | Missing | Drafts that may help | Needs a person or isolated account |
|---|---|---|---|---|---|
| 1 | Inventory, pins, schema, notifications off | this document; payload check in `payload-validation.ts` | approved pin lock; pinned tenant and account; a field allowlist | none | choose tenant and account; turn off notifications and automations there |
| 2 | Verified identity and ownership | bearer and Keycloak principals; agent registry; ingress denials shown in the AIO-136 proof | rest held privately; proof that no other service can reach the provider credential | #40 identity registry, mission authority | register the operator; AIO-106 serving evidence |
| 3 | Current policy at dispatch | risk, permission, tier and registry checks at submit | task create needs no approval at `R1`, but the pilot requires one; no egress or data classification; rest held privately | #40 policy kernel | approve the policy |
| 4 | Approval bound to exact payload | the whole command is stored with the approval; exact resume shown in the AIO-136 proof | no payload hash, account or policy version on the approval; adapter defaults not included; rest held privately | #43 `ApprovalBinding`, `hashGovernedAction`, `consumeActionApproval` | name the approvers |
| 5 | Credential isolation | the key is read inside Runtime and is not part of a command | no separate executor; Runtime holds a long-lived key; no enforced egress allowlist; no leak test | #43 `SecretBroker` port (reference version is synthetic only) | choose the vault; issue a scoped key for an isolated account |
| 6 | Claim before dispatch, reconcile | known-ambiguous writes are parked and not resent | `reconciliation_required` state, read-back, operator settlement; rest held privately | #43 envelope nonce port | none until staging |
| 7 | Kill switch and revocation | registry suspend and revoke stop new submissions; Core has a `FeatureGate` port | Runtime does not supply a `FeatureGate`; rest held privately | #40 capability grants and revocation receipts | decide who may stop and revoke |
| 8 | Linked evidence | execution, approval, events and side effect, linked through the execution | policy version, control and test ids, read-back; side-effect row does not name its approval; rest held privately | #43 evidence ledger schema and `checkEvidenceTrail` (needs a Data migration) | set retention and administrator limits |
| 9 | Staging suite | the local proof covers part of it | staging run; prompt injection, secret leakage, provider bypass, audit failure | test fixtures in #40 and #43 | staging environment and isolated account |
| 10 | Default-off deploy and canary | nothing for this pilot | flag for one tenant and action, digests, rollback record, canary | none | authorized maintainer, separate production approval, reviewer sign-off |

## Order suggested by the gaps

1. Decide the target (provider account or AION's own records) and approve a pin lock.
2. Close the privately held items; they come before any live write.
3. Require approval for this action, bind the full payload including defaults, and add
   read-back, reusing #40 and #43 if they are accepted.
4. Then staging with an isolated account.
