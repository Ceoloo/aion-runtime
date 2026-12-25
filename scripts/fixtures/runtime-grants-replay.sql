-- psql only: run solely in the empty, disposable aion_data DB created by
-- the replay CI fixture. No rows, customer data, remote URLs or app secrets.
DO $fixture$
BEGIN
  IF current_database() <> 'aion_data' OR current_user <> 'acl_fixture_admin'
     OR pg_catalog.to_regclass('public.actors') IS NOT NULL THEN
    RAISE EXCEPTION 'requires an empty disposable acl_fixture_admin cluster';
  END IF;
END $fixture$;
CREATE ROLE aion_migrator;
CREATE ROLE aion_app;
ALTER DATABASE aion_data OWNER TO aion_migrator;
GRANT ALL ON SCHEMA public TO aion_migrator;
SET ROLE aion_migrator;

DO $setup$
DECLARE n text;
BEGIN
  FOREACH n IN ARRAY ARRAY['events','telemetry_records','runs','missions',
    'approvals','actors','outcomes','evaluation_results','autonomy_grants','revenue_sessions']
  LOOP
    EXECUTE format('CREATE TABLE public.%I (id integer)', n);
  END LOOP;
END $setup$;

-- Independent assertion of the effective privilege matrix (not the guard).
CREATE FUNCTION pg_temp.check_acl(t regclass, want_insert boolean, want_update boolean)
RETURNS void LANGUAGE plpgsql AS $test$
DECLARE priv text; expected boolean;
BEGIN
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    expected := priv = 'SELECT' OR (priv = 'INSERT' AND want_insert)
      OR (priv = 'UPDATE' AND want_update);
    IF pg_catalog.has_table_privilege('aion_app', t, priv) <> expected THEN
      RAISE EXCEPTION 'unexpected effective % on % (wanted %)', priv, t, expected;
    END IF;
    IF priv IN ('SELECT','INSERT','UPDATE','REFERENCES')
       AND pg_catalog.has_any_column_privilege('aion_app', t, priv) <> expected THEN
      RAISE EXCEPTION 'unexpected effective column % on % (wanted %)', priv, t, expected;
    END IF;
  END LOOP;
END $test$;

-- Migration runner creates its checksum ledger before schema migrations.
CREATE TABLE public.schema_migrations (id integer);
-- Older pins, then independent additive prefixes, then repeated full replay.
\ir ../../sql/grants.sql
SELECT pg_temp.check_acl('public.events', true, false);
SELECT pg_temp.check_acl('public.telemetry_records', true, false);
SELECT pg_temp.check_acl('public.runs', true, true);
SELECT pg_temp.check_acl('public.schema_migrations', false, false);
DO $ledger_acl$
BEGIN
  IF NOT has_table_privilege('aion_migrator','public.schema_migrations','SELECT')
    OR NOT has_table_privilege('aion_migrator','public.schema_migrations','INSERT')
    OR NOT has_table_privilege('aion_migrator','public.schema_migrations','UPDATE')
    OR NOT has_table_privilege('aion_migrator','public.schema_migrations','DELETE') THEN
    RAISE EXCEPTION 'migration identity lost checksum ledger privileges';
  END IF;
END $ledger_acl$;

CREATE SCHEMA aion_auth;
REVOKE ALL ON SCHEMA aion_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA aion_auth TO aion_app;
CREATE TABLE aion_auth.principal_bindings (id integer);
GRANT SELECT ON aion_auth.principal_bindings TO aion_app;
\ir ../../sql/grants.sql
SELECT pg_temp.check_acl('aion_auth.principal_bindings', false, false);

CREATE TABLE public.forge_audit_events (id integer);
\ir ../../sql/grants.sql
SELECT pg_temp.check_acl('public.forge_audit_events', true, false);

CREATE TABLE public.interoperability_links (id integer);
CREATE TABLE aion_auth.connector_bindings (id integer);
GRANT SELECT ON aion_auth.connector_bindings TO aion_app;
CREATE TABLE public.connector_intent_receipts (id integer);
\ir ../../sql/grants.sql
\ir ../../sql/grants.sql
SELECT pg_temp.check_acl('public.forge_audit_events', true, false);
SELECT pg_temp.check_acl('public.interoperability_links', true, false);
SELECT pg_temp.check_acl('public.connector_intent_receipts', true, false);
SELECT pg_temp.check_acl('aion_auth.principal_bindings', false, false);
SELECT pg_temp.check_acl('aion_auth.connector_bindings', false, false);
SELECT pg_temp.check_acl('public.runs', true, true);
DO $schema_acl$
BEGIN
  IF NOT has_schema_privilege('aion_app','aion_auth','USAGE')
     OR has_schema_privilege('aion_app','aion_auth','CREATE') THEN
    RAISE EXCEPTION 'unexpected effective registry schema access';
  END IF;
END $schema_acl$;
