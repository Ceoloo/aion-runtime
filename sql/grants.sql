-- ============================================================================
-- AION Data — database privilege grants (least privilege, two-role model)
-- ============================================================================
-- Applied ONCE per environment through the MIGRATION identity (aion_migrator),
-- after aion-data migrations have created the canonical tables. This file is
-- the aion-infra realization of the "grant sketch" documented in
-- aion-data/docs/security.md. It is idempotent and safe to re-run.
--
-- Run automatically by the migrate job/entrypoint after migrations
-- (runtime/src/migrate.ts), or manually via scripts/migrate.sh — see
-- docs/database.md and docs/runbook.md.
--
-- Roles are created by Terraform (google_sql_user); this file only shapes
-- PRIVILEGES. Nothing here encodes business/authorization logic — that is AION
-- Core policy (aion-data/docs/security.md: "Integrity in the DB; authz in Core").
--
-- NOTE (managed providers): the DATABASE-level CONNECT and SCHEMA-level USAGE
-- grants below require the migration role to own (or hold grant option on) the
-- database and the `public` schema. On Cloud SQL the migrator is provisioned
-- with that ownership (it also creates every table, so all TABLE grants below
-- always apply). The per-table DML / append-only controls are the substantive
-- least-privilege boundary and hold regardless of database defaults.
-- ----------------------------------------------------------------------------

-- Fail loudly if the expected roles are absent (Terraform must have run first).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'aion_app') THEN
    RAISE EXCEPTION 'role aion_app missing — apply Terraform (database module) first';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'aion_migrator') THEN
    RAISE EXCEPTION 'role aion_migrator missing — apply Terraform (database module) first';
  END IF;
END
$$;

-- ── Schema ownership: the migrator owns and may change shape ────────────────
GRANT ALL ON SCHEMA public TO aion_migrator;

-- ── Application role: connect + DML only, NEVER DDL ─────────────────────────
GRANT CONNECT ON DATABASE aion_data TO aion_app;
GRANT USAGE ON SCHEMA public TO aion_app;

-- Read/write on all current tables…
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO aion_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aion_app;

-- …and on future tables the migrator creates, so a new migration does not
-- silently leave the app role without access (default privileges apply to
-- objects created by aion_migrator).
ALTER DEFAULT PRIVILEGES FOR ROLE aion_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE ON TABLES TO aion_app;
ALTER DEFAULT PRIVILEGES FOR ROLE aion_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO aion_app;

-- ── Append-only enforcement at the grant level ──────────────────────────────
-- events and telemetry_records are immutable facts (aion-data/docs/security.md):
-- the app role may INSERT and SELECT but never UPDATE or DELETE history.
REVOKE UPDATE, DELETE ON events            FROM aion_app;
REVOKE UPDATE, DELETE ON telemetry_records FROM aion_app;
ALTER DEFAULT PRIVILEGES FOR ROLE aion_migrator IN SCHEMA public
  REVOKE UPDATE, DELETE ON TABLES FROM aion_app;
-- (The blanket default-privilege revoke above keeps the app role INSERT/SELECT
--  only by default; per-table UPDATE is re-granted explicitly where mutable
--  operational state requires it — runs, missions, approvals, actors, outcomes.)
GRANT UPDATE ON runs, missions, approvals, actors, outcomes, evaluation_results, autonomy_grants, revenue_sessions TO aion_app;

-- ── Never: the app role gets no schema-modification or role privileges ───────
REVOKE CREATE ON SCHEMA public FROM aion_app;

-- Data 0016/0017/0019 are append-only. The earlier blanket grant also runs
-- on no-op migration replays. Never leave UPDATE on those existing tables.
-- Branches can have different migration prefixes, so absence is not an error.
DO $acl$
DECLARE
  table_name text;
  relation regclass;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'forge_audit_events', 'interoperability_links', 'connector_intent_receipts'
  ] LOOP
    relation := pg_catalog.to_regclass(pg_catalog.format('public.%I', table_name));
    IF relation IS NOT NULL THEN
      EXECUTE pg_catalog.format(
        'REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM aion_app',
        table_name);
      IF NOT pg_catalog.has_table_privilege('aion_app', relation, 'SELECT')
         OR NOT pg_catalog.has_table_privilege('aion_app', relation, 'INSERT')
         OR pg_catalog.has_table_privilege('aion_app', relation, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR pg_catalog.has_any_column_privilege('aion_app', relation, 'UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'Unexpected effective aion_app privileges on public.%', table_name;
      END IF;
    END IF;
  END LOOP;

  -- Only the migration identity mutates the checksum/lineage ledger.
  -- Runtime may observe its state, never rewrite migration history.
  relation := pg_catalog.to_regclass('public.schema_migrations');
  IF relation IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
      ON TABLE public.schema_migrations FROM aion_app;
    IF NOT pg_catalog.has_table_privilege('aion_app', relation, 'SELECT')
       OR pg_catalog.has_table_privilege('aion_app', relation, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege('aion_app', relation, 'INSERT,UPDATE,REFERENCES')
       OR NOT pg_catalog.has_table_privilege('aion_migrator', relation, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('aion_migrator', relation, 'INSERT')
       OR NOT pg_catalog.has_table_privilege('aion_migrator', relation, 'UPDATE')
       OR NOT pg_catalog.has_table_privilege('aion_migrator', relation, 'DELETE') THEN
      RAISE EXCEPTION 'Unexpected effective migration history privileges on public.schema_migrations';
    END IF;
  END IF;

  -- Identity provisioning belongs to Data/admin, not the Runtime app.
  -- Do not grant any missing privilege here. Check effective access, including
  -- inherited, PUBLIC and column-level grants, not only explicit app ACLs.
  IF pg_catalog.to_regnamespace('aion_auth') IS NOT NULL THEN
    IF NOT pg_catalog.has_schema_privilege('aion_app', 'aion_auth', 'USAGE')
       OR pg_catalog.has_schema_privilege('aion_app', 'aion_auth', 'CREATE') THEN
      RAISE EXCEPTION 'Unexpected effective aion_app privileges on schema aion_auth';
    END IF;
  END IF;
  FOREACH table_name IN ARRAY ARRAY['principal_bindings', 'connector_bindings'] LOOP
    relation := pg_catalog.to_regclass(pg_catalog.format('aion_auth.%I', table_name));
    IF relation IS NOT NULL AND (
      NOT pg_catalog.has_table_privilege('aion_app', relation, 'SELECT')
      OR pg_catalog.has_table_privilege('aion_app', relation, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_any_column_privilege('aion_app', relation, 'INSERT,UPDATE,REFERENCES')
    ) THEN
      RAISE EXCEPTION 'Unexpected effective aion_app privileges on aion_auth.%', table_name;
    END IF;
  END LOOP;

  -- Music Label (Data 0025) and CRM (Data 0026): who may see the records, and their change history, stay
  -- out of the app's reach, and the records stay behind row-level security.
  FOREACH table_name IN ARRAY ARRAY['label_members', 'label_history', 'crm_members', 'crm_history'] LOOP
    relation := pg_catalog.to_regclass(pg_catalog.format('aion_auth.%I', table_name));
    IF relation IS NOT NULL AND (
      pg_catalog.has_table_privilege('aion_app', relation, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_any_column_privilege('aion_app', relation, 'SELECT,INSERT,UPDATE,REFERENCES')
    ) THEN
      RAISE EXCEPTION 'Unexpected effective aion_app privileges on aion_auth.%', table_name;
    END IF;
  END LOOP;
  FOREACH table_name IN ARRAY ARRAY['label_state', 'label_artists', 'label_releases', 'label_agreements', 'label_earnings', 'crm_state', 'crm_records'] LOOP
    relation := pg_catalog.to_regclass(pg_catalog.format('public.%I', table_name));
    IF relation IS NOT NULL AND pg_catalog.has_table_privilege('aion_app', relation, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR relation IS NOT NULL AND NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = relation) THEN
      RAISE EXCEPTION 'Unexpected shared record access on public.%', table_name;
    END IF;
  END LOOP;
END
$acl$;
