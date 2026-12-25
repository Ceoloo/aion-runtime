# OL-001 incident: synthetic evidence crossed the production write boundary

**Status:** open. The runtime ledger is permanent incident evidence.
**CRM cleanup:** an operator reported manual deletion, but the required identifiers and deletion timestamp have not been recorded or independently verified. This record documents the authorizing path. Do not treat the report alone as verified cleanup. Removing the note from the client CRM does not retire OL-001.

## What crossed the boundary

A CRM note whose body is:

> Synthetic qualification snapshot (test data, not a real prospect)

was written through the live LeadConnector API onto the real Annfiera
contact in the AION Empire location (the ModernRelx / OL-001 client
record). The note labels itself as test data. The live API does not
store that label as a separate evidence class. It stores a note on a
client contact. Later agents, operators, analytics, memory retrieval,
and automations can read it as customer intelligence.

The run was reported as 11/11 governed tasks executed. That result is
consistent with the execution gate: each task was authorized on
capability, risk, tenant, and approval. `crm.note.create` is R1, so the
note did not stop for a human gate. Nothing in that path asked whether
the payload was eligible to become client CRM state.

## Authorizing path

Two entry points reach the same write:

1. `POST /v1/commands` → `submitCommand` in `src/gateway.ts`.
2. `POST /v1/missions/run` → `runMission` → `MissionOrchestrator`, which
   submits each workflow step through the same orchestrator.

For a note, the sequence is:

1. The caller supplies `serviceKey=crm.note.create@1` (or the mission
   step `crm-note`) with `payload.contactId` set to the existing client
   contact and `payload.body` set to the synthetic snapshot text.
   Operator Console production launches set `metadata.synthetic=false`
   and still copy the step body through unchanged
   (`workforce-control` `NewMission` `crm-note` payload). A proof or
   agent can send the incident sentence directly.
2. `submitCommand` builds an `AuthorizationRequest` and calls
   `PolicyEngine.authorize`. Grants, tenant, risk ceiling, and approval
   are checked. Caller-supplied permissions are not authority.
3. `src/control-plane.ts` classifies `crm.note.create` as **R1**. R1
   does not require approval. The decision is **ALLOW**. The same
   decision is what “11/11 governed tasks executed” records: governance
   of execution succeeded.
4. The orchestrator invokes `GhlAdapter.execute`. Until this incident,
   the adapter validated the payload shape, then called the selected
   backend. It did not classify the body.
5. With `GHL_BACKEND=live` (or production credentials inferring live),
   the backend is `LiveGhlBackend` (`name = 'ghl-live'`). `note.create`
   sends `POST /contacts/{contactId}/notes` to
   `https://services.leadconnectorhq.com` with the body unchanged.

`scripts/lib/proof-guard.mjs` refuses proof scripts that target known
production record ids, but only when a proof script sources it
(`AION_PROOF=1`). The production gateway does not run that guard. A
governed OL-001 task on the live runtime never consulted it.

Known production record ids are stored only as SHA-256 in
`scripts/lib/production-ids.json` (`sha256.ghlRecordIds`). This
document does not repeat raw contact or opportunity ids.

## Why the label was not a control

`synthetic=false` on a mission, `valueKind=synthetic` on a proof
report, and the words “test data, not a real prospect” inside the note
are all annotations. The write path persisted `payload.body` as the
CRM note. Downstream readers of the contact do not see the runtime
metadata unless they also have the execution ledger.

## What is preserved

OL-001 stays in the engineering incident evidence permanently, including
after the contaminated note is removed from the client CRM. It is a
regression case: a later runtime must not be able to reproduce this
write against a real client record.

Do not delete, as part of cleanup or as part of the code change:

- the OL-001 mission row and its `metadata` (cohort, launch mode,
  production-economic flag)
- execution objects, approvals, and `external_side_effects` rows for
  that run
- the live CRM note, until the deliberate cleanup below is done and
  its provider id is recorded here

Those rows are the incident artifact. They show which actor, capability,
and idempotency key were allowed to call the live API. The mission,
executions, approvals, and side-effect ledger remain after the note
itself is gone.

## Control added

`GhlAdapter.execute` now calls `assessLiveCustomerWrite` after the
idempotent-replay short-circuit and **before** `backend.execute` when
the backend is `ghl-live`.

A live customer-intelligence write (`note.create`, `task.create`,
`message.draft`, `message.send`, `contact.update`, `contact.enrich`)
is synthetic when any of these hold:

- the payload text matches synthetic / test-data / “not a real
  prospect” (and the same phrases for customer, client, and lead) or
  an `@example.invalid` address
- `metadata.synthetic === true`, `valueKind` is `synthetic` or `test`,
  or `dataClass` is `synthetic`, `test`, `validation`, or `fixture`
- `metadata.proof` is set (proof commands are test evidence)

Synthetic evidence is eligible only when:

- the target contact or opportunity id was returned earlier in this
  process from a fixture contact create (`@example.invalid`, no
  caller-supplied contact id), or
- the action itself is that fixture create

It is refused with `SYNTHETIC_TO_PRODUCTION_DENIED` when the target is
anything else, and always when the target id hashes to
`PROTECTED_LIVE_GHL_RECORD_SHA256` (kept equal to
`production-ids.json`). The refusal returns before `backend.execute`,
so LeadConnector is not called and no succeeded side-effect row is
inserted.

A payload that is not synthetic does not receive a boundary allow.
The disposition is `defer-to-policy`: the adapter continues, and the
ALLOW or DENY already made by `PolicyEngine` stands. A known
production contact with an ordinary qualification note is that case.

The adapter proof covers four outcomes against a stand-in production
hash (the suite does not embed a raw client id):

- synthetic metadata and a known production contact → deny
- a synthetic body and a known production contact → deny
- synthetic evidence on a contact this process just created at
  `@example.invalid` → allow that fixture only
- a non-synthetic note on a production contact → defer to policy, and
  the live backend is invoked

Reads are unchanged. A stage-only `opportunity.update` whose payload
is not synthetic text stays on the policy decision, including the
live-acceptance restart path, because that command is not
customer-intelligence text. A stage update that carries the incident
sentence is refused.

Fake-backend writes stay eligible. They never reach GHL.

`ghl-live-capability-proof` now creates an `@example.invalid` contact
and writes its note there. Reads of the configured client contact
remain read-only.

## CRM cleanup (operator report recorded; evidence incomplete)

The prior cleanup request is historical. Do not repeat a deletion based on this
report or guess a provider record ID. An authorized operator may independently
verify the existing note status after the required serving identity and access
checks. If an exact deletion is separately authorized, retain the provider note
ID, UTC time, operator identity and contact ID SHA-256. Do not change unrelated
CRM records or delete the permanent OL-001 ledger. A verified deletion does not
close the incident or authorize another acceptance run.

The operator report below supersedes the earlier “not done” status, but it
does not verify the actual deletion.

## Cleanup update — operator report (2026-10-20; incomplete)

**Recorded at:** 2026-10-20T07:48:23Z (recording time; not the deletion time).
**Source statement:** “Note deleted manually.”
**Provider note ID:** not supplied.
**Deletion time (UTC):** not supplied.
**Operator identity:** not supplied.
**Contact ID SHA-256:** not supplied; raw contact ID is intentionally omitted.
**Independent CRM verification:** not performed in this review.

This records the operator’s report without claiming that the exact note was
verified as deleted. The required metadata must be added before this cleanup
can be marked complete. No OL-001 mission, execution, approval, or
`external_side_effects` row was modified in this review. The pre-existing
Annfiera payment remains untouched and excluded from GE-001 attributed cash.

## Cleanup ticket canceled as superseded (2026-10-26)

The [cleanup ticket AIO-36](https://linear.app/aion-empire/issue/AIO-36/p0-authorized-ghl-cleanup-of-identified-annfiera-synthetic-note)
was canceled because AION intends to retire GHL in favor of self-hosted Twenty.
Cancellation is not successful cleanup. The operator report remains unverified;
no provider note ID, deletion time, operator identity or contact hash was recorded.
The OL-001 incident and its evidence exception remain open. Records touched by
OL-001 stay excluded from any migration or backfill until verified clean.

The canonical [GE-001 checklist](https://github.com/Ceoloo/aion-docs/blob/main/roadmap/governed-execution-certify.md)
and release manifest remain authoritative. The proposed Twenty retarget in
[aion-docs #107](https://github.com/Ceoloo/aion-docs/pull/107) requires separate
review. This incident record does not approve a new provider, change the current
certification sequence, resolve the evidence exception, or authorize cutover.
Production GHL stays unchanged until CRM-001 Gate D passes.

The OL-001 mission, executions, approvals and external side-effect ledger remain
permanent incident evidence. The synthetic-to-production boundary remains a
regression requirement, including for any proposed Twenty write path. The
pre-existing Annfiera payment stays excluded from GE-001 attributed outcome.
