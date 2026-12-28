# Approval-decision identity (POST /v1/approvals/:id/decision)

**Rule (auth mode `required`, i.e. every staging/production deployment):** the approver is *derived on the server* from the authenticated principal.

```
Bearer token ──authn──▶ Principal (principalId, kind, actorId, tenantIds, roles)
                              │  role `approve` required
                              ▼
                 approvals.decided_by = principal.actorId   (FK → actors; must be a registered HUMAN actor)
```
- The body needs only `approve` (and optional `note`). `decidedBy` may be omitted; if sent it must equal `principal.actorId`, else `403 approver_mismatch`.
  A client-supplied `actor` object is never used (not to identify, not to register): a different `actorId` is `403 approver_mismatch`; the same id is ignored.
- The approver actor is **not** created from the request. If `principal.actorId` is not a registered human actor → `403 actor_not_registered` (register it out of band).
- **Tenant boundary:** the request's `x-aion-tenant-id` must be one of `principal.tenantIds`, and the approval's own tenant (`approvals.tenant_id`, else its execution's tenant, else the command's)
  must be that tenant. Unknown/undeterminable tenant → `403 tenant_forbidden`. (Before this change the route did not check the approval's tenant at all — an operator bound to tenant A could decide tenant B's approval.)
- Unchanged: a worker cannot approve its own gate; only human actors approve; a decided approval cannot be re-decided (`409`); a *rejection* is answered `403` with body `status: denied`.
- `mode=open` (local proofs only) keeps the legacy contract (body identifies the approver).

## What an approval can still start
- **Once.** The decision and its use are conditional writes in PostgreSQL. Of several concurrent decisions, also across Runtime processes, one wins and the
  others get `409`. `approvals.consumed_at` is set right before the work starts.
- **In time.** New approvals expire after `AION_APPROVAL_TTL_HOURS` (default 72, 1–720). Granting an expired one is `409`; it stays pending and can be rejected,
  and the work needs a new request. A row stored without an expiry, or with one that
  cannot be read, counts as expired: approvals from before this limit can only be rejected.
- **Only while the authority stands.** Runtime reads the stored actor again at the decision and right before the work starts, for commands and for every mission
  step. If the agent was revoked, suspended, moved to another tenant, lost the permission or was lowered to a tier
  that cannot do this, the approver gets `403` with a code (`agent_revoked`,
  `agent_tenant_changed`, `permission_withdrawn`, `action_tier_denied`, …), the run and execution end `denied` with an `execution.refused` audit entry, and the approval is used up.
  Work that rested on an autonomy grant is refused the same way (`autonomy_withdrawn`) if the grant was withdrawn meanwhile.
- **Never above the agent's action tier.** The same check runs before every mission step, when a mission is launched, resumed or continued after an approval:
  an `observe` agent cannot run an execute-tier step, and no approval is opened for it. Earlier steps that its tier allows have already run by then.
- **Only with a complete registry record.** Where callers must sign in (`AION_AUTH_MODE=required`), or once an agent has a policy version, execute-tier work needs every
  SIS-AG-02 field. A mission step is refused with `registry_incomplete` and the missing fields, as a single command already was. `GET /v1/registry/review` lists the gaps.
- A mission refused at launch, on resume or in a continuation answers with `error` and `message`, each step has its `refusal`, and the execution gets an `execution.refused` audit entry.
- A change that lands while the provider call is already on its way cannot stop that call.

## Audit attribution
`approvals.decided_by` = the approver actor id. The execution audit trace event `approval.granted|rejected` now records `{approvalId, decidedBy, principalId, principalKind, identitySource:"derived"}`,
and the `gateway_approval_decided` log adds `principal_id`; denied attempts log `gateway_approval_decision_denied` (code, principal).

## What the identity means
A principal is a **credential**. If several people share one operator token, `decided_by` identifies that **operator account**, not a uniquely authenticated person. To attribute to a person, issue one principal
(and one registered human actor) per person, or put the person's name in `note` and treat it as asserted. `act_human_ops_1` in `.env.example` is a template value, not a verified identity.

## Tests
`npm run proof:approval-use` (two Runtime processes, one PostgreSQL) and `dist/approval-use.test.js` cover what an approval can start.
`npm run test:decision-identity` (10 unit tests, mutation-checked) and an end-to-end run against a real process + an isolated Postgres restored from production (impersonation, cross-tenant, unauthorized, unregistered, repeat, authorized approve/reject).
