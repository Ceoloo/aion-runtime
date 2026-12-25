# Factory artifact → UIF-003 receipt: synthetic conformance only

This review candidate adds a test-only contract model around the **existing** Runtime route handler, not a new gateway. It calls the actual compiled `GovernedConnectorGateway` and `RuntimeConnectorRegistry` directly. No listening server, real provider, model, live credential, real GitHub/Linear action, or PostgreSQL deployment is used.

Run after a normal isolated Runtime build on Node 22:

```sh
npm run build
node --test scripts/lib/factory-receipt-conformance.test.mjs
```

The three helpers under `scripts/lib/factory-receipt-fixtures/` are synthetic fixtures only. Production Runtime imports none of them; they are not included in the Runtime service. Temporary SQLite stores represent immutable receipts and artifact conflict/restart behavior, **not** real AION Data or PostgreSQL RLS. The proposed `aion.factory.proposal.v1` shape is an opaque, provider-neutral artifact held outside the Runtime route. Its synthetic witness checks scope, author/reviewer, plan and SHA-bound test/review/CI evidence; fixture witnesses and caller digests are not human approval. Runtime receives only `{externalRef, capability}`; `code.review` is the same synthetic capability used by the existing connector tests. No service/capability has been registered.

The tests demonstrate:
- first 202/replay 200, immutable reference, exactly one fixture receipt; no run/execution reference or dispatch authority;
- rejection of caller identity, extra payload/approval/provider fields, wrong tenant/instance/actor/capability, revoked binding, unapproved paths/changed evidence, and changed artifact under the same issue;
- unknown before/after receipt acknowledgment, restart and reconcile using only the same ref, never blind retry or failover;
- compatible interchangeable inert fixture adapters preserve artifact identity and no-authority semantics; incompatible version/capability/tenant/workspace/egress/risk/budget or ambiguous prior execution refuses eligibility.

The local fixture proposal journal deliberately rejects conflicting revised work after an unresolved receipt. It is not an additional canonical ledger. Actual authorization and approval are Core-owned; identity binds at Runtime; artifact/receipt/execution lineage and durable state are Data-owned. Runtime's current ingress remains default off, local disposable-only, receipt-only. The fixture's adapter eligibility is a specification/model, not actual UHP, provider execution or release approval. Real canonical dispatch, budget, Compute reservation, verified review, cancellation and reconciliation remain separate gates. Do not count these assertions as production evidence or enable a connector/workspace/worker.

The existing exact candidate PR-only CI pin matrix is extended to this named review branch only; no pin value, default/release path or publish gate changes. Do not merge or deploy from these test results. Related: [governed connector gateway](governed-connector-gateway.md), [ADR-021](https://github.com/Ceoloo/aion-docs/blob/main/adr/ADR-021-sovereign-agent-platform-boundaries.md).
