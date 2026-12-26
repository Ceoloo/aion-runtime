# UIF-003 — Governed Connector Gateway (candidate)

The existing Runtime HTTP gateway is the only connector ingress; no new service or memory store.
The candidate is disabled by default. Only required API-key auth, dedicated invoke-only connector credentials, loopback HTTP, a disposable local PostgreSQL database named `aion_connector_test` using `aion_app`, and fake CRM/harness-off/smoke-off are eligible. Staging and production refuse to boot with the feature enabled. Keep the production dependency pins unchanged.

| Route | Required current binding permission | Outcome |
| --- | --- | --- |
| POST /v1/connectors/:source/:instance/intents | intent.submit + named capability | 202 first receipt, 200 exact replay |
| GET /v1/connectors/:source/:instance/intents/:externalRef | reference.read | scoped receipt |
| GET /v1/connectors/:source/:instance/references/:externalRef | reference.read | immutable run/execution reference only |

All requests require authenticated identity and explicit tenant header. POST accepts only `externalRef` and `capability`. The server derives source/instance, actor, principal, tenant, binding version and request ID. Dedicated credentials cannot use legacy execution, approval, or registry routes. DB acceptance rechecks the binding; immutable receipt uniqueness prevents duplicate intake. No prompt or secret stored. No command, approval, execution, run, provider call, or job is created. A receipt is **not** execution authorization. 409 is a conflict/unavailable receipt; 503 is uncertain, reconcile the same externalRef rather than invent a new one. A revoked or expired binding cannot read or accept; no credential or external reference is logged by the connector route.

Next gate: approved dispatch state machine, per-execution policy/approval/budget, durable linkage/recovery and evidence, reviewed provisioning/key rotation, abuse limits and production rollout authorization. Candidate only; actual Paperclip/Herdr/IAN clients remain disconnected.

## Next-gate executable contract model

Run `python3 -B scripts/fixtures/uif003_dispatch_contract.py -v`. The CI step executes nine reference-model tests for receipt-only intake, missing authorization/admission, tenant separation, restart before durable worker claim, restart after claim but before send, provider outcome without acknowledgment, concurrent claims, binding revocation before dispatch, and contradictory evidence. The model uses two disposable SQLite files and a fake provider without deduplication. No external requests are performed. The `received` receipt intentionally confers no dispatch authority.

This is an acceptance specification, not an implementation of the Runtime dispatch gate. SQLite, modeled boolean grants and exception-injected restarts do not establish PostgreSQL RLS, exact-payload approvals, durable budget reservation, real-process recovery or a provider's guarantees. Port assertions to the existing disposable PostgreSQL integration suite, using canonical receipt-to-execution linkage, Core policy/exact approval, Compute admission, atomic reservation and a separate provider ledger; kill and restart worker processes at each durable boundary. When the provider outcome cannot be established, keep an explicit reconciliation-required state, never blindly retry. Do not mark AIO-139 complete until those canonical tests pass and the remaining release gates are reviewed.
