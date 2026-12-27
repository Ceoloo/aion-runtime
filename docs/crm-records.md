# Shared CRM, Calendars and Conversations records

Off by default. The records and the rule for who sees what live in AION Data
(`docs/architecture/crm-records.md` there, migration 0026). Runtime signs the person
in, names them to the database and checks input. Nothing here sends a message, invites
anyone or takes a payment.

## Turn it on

1. Back up, then upgrade the database to a Data version that includes 0026.
2. Set `AION_AUTH_MODE=required` and `AION_CRM_RECORDS_ENABLED=true`.
3. An administrator adds each person with the migration login. The SQL, and what each
   permission opens, are in the Data document.

Only signed-in `operator` principals with the `invoke` role are accepted. Agent and
service credentials are refused even if someone adds them as members.

**Command Center signs in to Runtime as one principal.** Until people have their own
sign-in, everyone who can open Command Center has that principal's access, including to
customers' messages and opportunities. Per-person access is enforced here and in the
database already. It takes effect once each person has their own principal.

## Routes

| Route | |
|---|---|
| `GET /v1/crm/records` | Everything this person may see, up to 1,000 at a time |
| `GET /v1/crm/records?since=<version>` | Only what changed since then |
| `GET /v1/crm/records?version=<v>&after=<cursor>` | The next page of the same read |
| `POST /v1/crm/changes` | `{version, changes}`, up to 2,000 changes, all or none |

Refusals: `crm_forbidden`, `crm_stale`, `crm_in_use`, `crm_invalid`. Runtime logs who
saved how many changes, never what was in them.
