# Runtime composition and agent adapters — proposed

Preserve ADR-002/003: Runtime remains sole governed HTTP ingress and composition root, consuming pinned Core and Data. Existing serviceKey commands, approvals and execution reads are unchanged. Agent OS is a bounded execution adapter, not a replacement gateway. No direct provider SDK or infra source imports.

## Increment
- Inventory existing execution adapter and service catalog contracts; add a deterministic test adapter behind explicit disabled-by-default config only after Core review.
- Trusted server principal and tenant drive policy. Dispatch only after authoritative approval; derive a narrow, expiring, audience-bound execution grant from the permitted request. Exact protocol must be ratified; never forward ingress bearer tokens.
- Adapter invokes Agent OS through versioned interface; bounded timeout, cancellation, result normalization, correlation and redaction. Report evidence through Core/Data ports; never accept worker-asserted permission or tenant.
- Unknown completion enters reconciliation; preserve stable idempotency and no blind replay of external effects. Existing routes/health/config and revenue proof unaffected.
- Sentinel opt-in identity work remains separately gated: no automatic fallback or production enablement; verify migration and binding state in staging.

## Acceptance
Contract pin lock, typecheck/build, existing acceptance and portability suite, denied/pending actions never dispatch, wrong tenant/expired grant denied, restart and duplicate submission, uncertain result reconciliation, release SHA/readiness. Existing production maintainer authorization and rollback procedure stay unchanged. No feature activation or deployment by this proposal.

## Cross-repository invariants
- Proposed architecture; requires ratification in aion-docs before implementation or activation. Existing ADR-002, ADR-003, ADR-016 and platform contract lock remain binding.
- Core decides; Runtime is the sole governed command ingress; Data persists canonical truth. Satellites are authenticated clients/adapters, never alternative authorization authorities.
- Use existing tenant, actor, run, execution and approval identifiers and pinned contracts. Never trust client-asserted tenant or role. Fail closed on missing/stale authority; no public inference for protected data.
- No production activation, migration, remote execution, or credential changes are authorized by this document.
- Shared proposal: https://github.com/Ceoloo/aion-docs/blob/architecture/sovereign-platform-consolidation/architecture/agent-platform-consolidation.md
