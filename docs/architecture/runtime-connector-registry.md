# UIF-002 — Runtime Connector Registry (review candidate)

**No live HTTP route, no automatic registration, no provider dispatch, no dependency pin promotion.** The Runtime module is callable by server code and tested against the current pinned Core; an isolated PR-only CI job uses the exact Data candidate c6e9e34d29ff21289a62aecf6b05df2e799199af, disposable PostgreSQL and synthetic data. Default serving pins are unchanged.

## Trust and ownership

- Sentinel / existing Runtime authenticator establishes a canonical principal; the registry never receives a bearer token or accepts caller-supplied identity.
- Runtime requires auth mode=required, a trusted tenant context, service or agent-worker principal, and invoke role; checks a fresh Data binding by tenant, connector family, installation, principal, actor and kind. Missing, expired, disabled or revoked bindings deny. No cache, wildcard, fallback, role inheritance, or in-process registry of authority.
- AION Data owns the durable connector binding. The app role has SELECT only. Human-authorized provisioning and change audit remain separate. Source instances are opaque IDs, not arbitrary URLs. The read-only lookup requires the same tenant context in PostgreSQL.
- Core's durable Actor and PermissionEvaluator enforce explicit `interop.reference.read` or `interop.intent.submit`; requested intent capability must be explicitly listed both on the binding and the actor and not forbidden. Agent tenant and active registry state are required. Admission is not Core's full PolicyEngine or execution authority.
- `readReference` checks the admitted exact source/installation/external ref, reads Data's UIF-001 immutable link, and returns only scoped IDs. No arbitrary execution lookup, reverse enumeration, payload, status, or verified outcome in this first projection.
- `intent.submit` is **preflight only**. The registry does not create a command, approve a request, admit resources, issue a token, mutate a provider or run a task. Runtime must derive a canonical command from authenticated context, apply Core/Compute gates, recheck authorization immediately before dispatch, retain durable idempotency and reconciliation, and record audit evidence before exposing ingress. Revocation prevents subsequent checks, not retroactively in-flight work.

## Acceptance

- Synthetic unit proofs: independent operation/capability checks, auth mode and tenant, source and principal spoof, actor grants/forbidden and revocation, binding expiry/revocation, malformed data, error redaction, read minimization.
- Candidate-only integrated proof: real Data migration and app-role lookup, scoped durable correlation read, distinct read and submit, narrowing/revocation observed without caching, fresh registry still denied.
- Before mounting: reviewed Core/Data/Sentinel pin lock, grant and provisioning audit, authenticated route-specific operation selection, link-level authorization and status projection review, durable pre-dispatch correlation and unknown-outcome reconciliation, production approval. No direct satellite DB connection and no unattended live connector activation.
