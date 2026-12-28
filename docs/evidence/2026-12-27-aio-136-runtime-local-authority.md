# AIO-136: Runtime authority, approval and restart recovery (local proof)

2026-12-27. **Not a certification and not an independent review.** The author of the
tests also ran them. Several requirements are not met, so AIO-136 stays open.

Some unmet requirements are marked *details held privately* because this repository
is public. They are not reproduced here or in the script.

## What was tested

| Component | SHA | Role |
|---|---|---|
| Runtime | `2f6245a79d66fc4832d453104f70d85cc567b2ec` (`main`) plus these proof files, no source change | candidate; serving status unknown |
| Core | `7eca6a208224fda0de00e8549ba73d3542b2f2bb` (default pin) | candidate; serving status unknown |
| Data | `66f7f9cc5c9ad544073a789342d6fe8b32947582` (default pin, migrations 0001 to 0015) | candidate; serving status unknown |
| Sentinel | `b2ff8d26e0a0c2ed3265bb72440f346fc15d80b7` (default pin) | installed; this proof uses API-key principals, not Keycloak |
| Agent OS fixture | `a6caa0a42162fcc55886854e7785de387c5641ac` (pinned in CI) | used only by the existing compatibility test, not by this proof |

**The approved pin lock that AIO-136 asks for does not exist.** This is today's `main`
with its default pins from `scripts/setup-deps.mjs`. No pin was changed. Core `main` is
4 commits ahead of the Core pin (the pin also has 1 commit `main` lacks) and Data `main`
is 20 ahead of the Data pin. Runtime #84 proposes a new Data pin. No deployment was
contacted, so nothing here says what is serving.

## How

`npm run proof:runtime-local-authority` starts the built Runtime entrypoint as its own
process, `AION_AUTH_MODE=required`, on PostgreSQL 16, and drives it over HTTP. It kills
Runtime with SIGKILL twice, once in the middle of a provider write.

The provider is synthetic. `scripts/lib/authority-proof-provider.mjs` wraps the fake CRM
backend and appends every adapter entry, provider call and applied write to a file
outside Runtime. "0 dispatches" is read from that file, not from Runtime's own ledger.
No network, provider, cloud or live database is involved. Actors and the matching and
mismatching autonomy grants are provisioned directly in the disposable database.

```bash
# an empty disposable database with the aion_migrator and aion_app roles, as in ci.yml
export MIGRATION_DATABASE_URL=... DATABASE_URL=... DATABASE_SSL=false
npm run proof:runtime-local-authority
```

A `GAP` line pins today's behaviour for a missing feature. It is not a pass. Exit 0 means
behaviour is unchanged, not that every row below is met.

## Result

| Requirement | Result | Test | Evidence |
|---|---|---|---|
| Approved pin lock | **NOT MET** | none | does not exist |
| Approval expiry denied | **NOT MET** | none here | details held privately |
| Wrong tenant denied, every path | **NOT MET** | none here | details held privately; see also Runtime #88 |
| Wrong tenant denied, cases tested | PASS | C1, C2 | foreign principal, foreign resource and foreign approver refused, 0 adapter dispatches |
| | PASS | C3 | foreign workspace is refused inside the adapter: 1 adapter entry, 0 provider calls |
| Revocation denied, every path | **NOT MET** | none here | details held privately |
| Revocation denied, new submissions | PASS | F1, D2 | suspended or revoked agent 403; revoked grant puts the gate back; 0 dispatches |
| Ambiguous effect reconciled | **NOT MET** | H2 | no read-back and no route to settle it; still `failed` after restart |
| Ambiguous effect never retried or reported as success, every path | **NOT MET** | none here | details held privately |
| Same, cases tested | PASS | H1, H4 | after a timeout it is reported failed; resubmitting after a timeout or a crash sends nothing |
| Concurrent duplicates cause one effect, every path | **NOT MET** | none here | details held privately |
| Same, concurrent submits | PASS | I1 | 10 at once, 40 rounds, 1 dispatch each |
| Ledger attribution, integrity | **NOT MET** | none here | details held privately |
| Ledger attribution, side-effect row names its approval | **NOT MET** | J2 | linked only through the execution |
| Ledger attribution, normal path | PASS | J1 | tenant, actor, service, run, approval, approving principal, execution, provider resource |
| No raw provider errors to the caller | **NOT MET** | none here | details held privately |
| Cost ceiling | **NOT MET** | L1 | `costBudget` 1, action cost 4 units, dispatched; Core can deny on an estimate, Runtime supplies none |
| Deny never dispatches | PASS | A1, A2 | no token, missing permission, policy DENY, risk ceiling, human rejection: 0 dispatches |
| Pending never dispatches | PASS | B1, B2 | 0 dispatches, including after SIGKILL and restart |
| Grant scope mismatch waives nothing | PASS | D1, D2 | service, tenant, environment, agent, issuer, R3 and caller-supplied: 0 dispatches; the matching grant dispatches 1 |
| Approved exact payload runs once and survives restart | PASS | G1 | approved after SIGKILL; payload equals the parked one; second decision 409; 1 dispatch |
| Stable receipt | PASS | G3 | side-effect row identical after another crash and restart |
| Independent review | NOT COVERED | | needs another reviewer |
| Keycloak principals, mission runs, database loss in mid-request, cumulative or tenant budgets, live provider behaviour | NOT COVERED | | |
| Time-limited autonomy grants | NOT COVERED | | grants have no expiry time to test |

Script total: 16 PASS, 3 GAP.

## Checks

- Every step of the CI `verify` job ran locally and passed, each database proof on a fresh
  database, including the Agent OS fixture test.
- Eight guards were broken on purpose and restored. Seven alone made the script fail:
  registry revocation, grant issuer, caller-supplied grant, no resend after an ambiguous
  write, submit coalescing, human gate, single decision. The eighth, approver tenant, is
  held by three layers (tenant header, approval owner, row security); the script failed
  once all three were removed.

## Reused, not repeated

| Existing proof | Already covers |
|---|---|
| `proof:mission003` | tenant, identity and budget decisions inside the policy engine, without HTTP |
| `proof:mission008` | earning, using and demoting an autonomy grant |
| `proof:mission009`, `proof:revenue-workflow` | CRM writes, approval resume after a graceful restart, side-effect ledger |
| `proof:ghl-acceptance-fixtures` | adapter failure shapes |
| `certify:platform-v01` | several domains on one Runtime |

Those run with `AION_AUTH_MODE=open` and rely on Runtime's own records. This proof adds
`required` mode, SIGKILL, and counting on the provider's side.
