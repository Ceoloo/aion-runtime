# Autonomy grants

An active L4 grant lets one agent run one R0–R2 catalog service without a human
gate. R3 services always keep theirs.

With `AION_AUTH_MODE=required` (staging and production):

| Question | Answer |
| --- | --- |
| Who can issue one? | A registered human whose principal has the `approve` role, in their own tenant |
| For what? | A registered agent in that tenant and one active R0–R2 catalog service (`serviceKey` is required) |
| On what basis? | Runtime's own execution records. Evidence, risk and `grantedBy` in the request are ignored |
| Where does it apply? | The deployment that issued it: `production`, or `staging` for everything else |
| Who can withdraw one? | Any principal bound to the tenant, since withdrawing only restores the gate |

`autonomyGrant` in request metadata is dropped. Runtime attaches the stored
grant or none.

## What counts as track record

The agent's finished runs of that service among the tenant's newest 500
executions. A denied or rejected run counts as a violation. Quality comes from
evaluations: a run with none scores zero, and the worst of several is used.
The thresholds are unchanged and live in Core
(`AUTONOMY_PROMOTION_THRESHOLDS`).

Runtime records the service on an execution from this version on, so earlier
runs do not count. Runs started through `/v1/missions/run` do not count either.

Rollbacks are not recorded today, so they are not part of the calculation.

## When upgrading

Grants stored without a recorded issuer stop waiving approval. List them with
`GET /v1/autonomy/grants?status=active`, and reissue any that are still wanted.

Local proofs with `AION_AUTH_MODE=open` can still issue grants from supplied
evidence.
