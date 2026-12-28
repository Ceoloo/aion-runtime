# Tenant boundary

A principal can only act in its own `tenantIds`. The `x-aion-tenant-id` header
picks one of them. Naming any other tenant is refused on every route with
`403 tenant_forbidden`.

With `AION_AUTH_MODE=required`, work submitted by a person without the header
goes to their key's tenant when it has only one.

## When more than one tenant shares a Runtime

Some tables in Data have no tenant column yet, so Runtime also checks who owns a
record. This starts as soon as the configured keys cover more than one tenant,
and always with Keycloak.

| Record | Rule |
| --- | --- |
| Runs, outcomes, evaluations | The run's execution must belong to the caller's tenant |
| Repeated `requestId` | Replayed only to the actor or tenant that first used it, otherwise `409` |
| Missions | Used only by a tenant that has already run them, or by the first to run a new one |
| Stored missions and workflows | Can't be rewritten while launching work (`409`) |
| Revenue sessions | Unavailable (`403 single_tenant_only`) until Data records their tenant |
| Work submitted by a person | Needs the header if the key has several tenants |

An agent record can never replace a person, or another tenant's agent, whatever
the number of tenants.

## Before adding a second tenant

- Executions saved without a tenant, and the runs, outcomes and missions tied to
  them, stop being reachable through these routes.
- Workflow definitions and the service catalog are shared. A tenant that knows a
  workflow's id can run it and see its steps, so keep private details out of them.
- Move anything that relies on revenue sessions first.

`npm run proof:tenant-boundary` checks all of this against a real database.
