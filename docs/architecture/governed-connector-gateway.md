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
