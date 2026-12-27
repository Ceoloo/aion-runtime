-- Exact Data 3ba67e07 (the default pin), post-migration replay and actual image boot
-- proof. Run only against each CI job's newly provisioned disposable DB.
DO $fixture$
DECLARE t regclass; v text; wanted text;
BEGIN
  IF current_database() <> 'aion_data' THEN
    RAISE EXCEPTION 'Expected disposable aion_data CI database';
  END IF;
  IF (SELECT count(*) FROM public.schema_migrations) <> 25 THEN
    RAISE EXCEPTION 'Expected exactly 0001–0020 and 0022–0026';
  END IF;
  FOR v, wanted IN SELECT * FROM (VALUES
    ('0001', 'c845698a3accbce640ec0f203522eacca4fdc6db30262b0a01bf15054c74c5df'),
    ('0002', 'f300d3e97ae16dfad12e41b43b5ddea3c570e9f858dda09e29b5eda3a6770e8c'),
    ('0003', '96089b2ac66067bd49b0db09d55a02819654576a277e5b9515adace1526bd358'),
    ('0004', 'cc60a33bd5e5caffd5af2232e71daad864c0edb7a4e1a9f1b8c81b4d751e1f1a'),
    ('0005', '94ec7d36753827cd4bf2a4f65fe5d0ffe7ba870ade4f81702c458492b267e119'),
    ('0006', 'aab391145f8b5035c29a405ee875402b2b3b075c4848f8eae37be06a6cfe99f3'),
    ('0007', '81cf37fd1a2891f6a356c2472c9da50c4ba5b77d449e17d80513125a58942da2'),
    ('0008', 'e877d74cc24a7b3874f18d69f06473b96bb93d96ca3bd24f6a524a3c6dbcf173'),
    ('0009', '345ddb23481324fb95d6aaaf1ea99981c5b2b5df1382686bace214412eb0f14d'),
    ('0010', '42c27374ab8a21fb013a402a8c35a007b9947d974f02a8b334646fa9e5245577'),
    ('0011', 'cfdb628e73472b00756c19ce3a92ce6c722e5181e5176289ba11245fc1ae3296'),
    ('0012', 'ac610e074fc83e3ed0e10c09f4bddd6fd775f9436aac7de437ae49433a8ce9af'),
    ('0013', '919439bdc399dcd9a0d960ebe05f8ecdf8128f2d6dcc7eb4076bf41df9574a60'),
    ('0014', 'c2cebcf27fa414ef72a82f51e4ad8e291e6bc87d1a4f5441a51c5922503401c7'),
    ('0015', '011bedfa45117a0ade9be9584ab21e1cd1ea1972c9a1ca6c89a99e79ffcbf778'),
    ('0016', '522e35c871a31341da84f8a519a7b397a0a97b21d6082c4677d1462ee87ecc6f'),
    ('0017', '43cbae43bf263884d65db1694cf84eaa2388f276931ccab7ebac22d6f074ce62'),
    ('0018', 'ecc6c4739f9d4d2520b33d01301438dd7e25acc158ea8ebaee97797a8f54bc55'),
    ('0019', '0ff45699a2855a692dd15a9c62c54653a89fd9ff96522916bbc846ea47c27f2f'),
    ('0020', 'b936efba4aaa7aa38a79eec78147c83760c465c796b12150c906d42005062f1e'),
    ('0022', 'db5cb6cdd29a6387b7c6d8867abf4c00b9196e080a048fb6c9cc48b2160dd43e'),
    ('0023', '2c6942417ad8487617597677460afd7801b856de6f301b1a167d89221d4346d7'),
    ('0024', '3823a16fe0bf46d480b1bca7cb609d59564f9d72bcf85a8fdb29dcf7b57ab539'),
    ('0025', '93ca724aba58f9a3bb8c484d1162d14510e0c6469f4ef8982ea2e0fc8539909d'),
    ('0026', '2e3405440faf2016bba814506bec4148cdad1f07f00201c951e46c94caf80959')
  ) AS expected(version, checksum) LOOP
    IF NOT EXISTS (SELECT FROM public.schema_migrations m WHERE m.version=v AND m.checksum=wanted) THEN
      RAISE EXCEPTION 'Missing exact candidate migration checksum for %', v;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'public.forge_audit_events'::regclass,
    'public.interoperability_links'::regclass,
    'public.connector_intent_receipts'::regclass
  ] LOOP
    IF NOT has_table_privilege('aion_app', t, 'SELECT')
      OR NOT has_table_privilege('aion_app', t, 'INSERT')
      OR has_table_privilege('aion_app', t, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_any_column_privilege('aion_app', t, 'UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'Incorrect effective append-only ACL for %', t;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND relforcerowsecurity)
      OR (SELECT count(*) FROM pg_policy WHERE polrelid=t) <> 2
      OR EXISTS (SELECT FROM pg_policy WHERE polrelid=t AND polcmd NOT IN ('r', 'a')) THEN
      RAISE EXCEPTION 'Incorrect append-only RLS for %', t;
    END IF;
  END LOOP;
  IF NOT has_table_privilege('aion_app','public.schema_migrations','SELECT')
    OR has_table_privilege('aion_app','public.schema_migrations','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege('aion_app','public.schema_migrations','INSERT,UPDATE,REFERENCES')
    OR NOT has_table_privilege('aion_migrator','public.schema_migrations','SELECT')
    OR NOT has_table_privilege('aion_migrator','public.schema_migrations','INSERT')
    OR NOT has_table_privilege('aion_migrator','public.schema_migrations','UPDATE')
    OR NOT has_table_privilege('aion_migrator','public.schema_migrations','DELETE') THEN
    RAISE EXCEPTION 'Incorrect effective migration checksum ledger ACL';
  END IF;
  IF NOT has_schema_privilege('aion_app', 'aion_auth', 'USAGE')
      OR has_schema_privilege('aion_app', 'aion_auth', 'CREATE') THEN
    RAISE EXCEPTION 'Incorrect auth schema ACL';
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'aion_auth.principal_bindings'::regclass, 'aion_auth.connector_bindings'::regclass
  ] LOOP
    IF NOT has_table_privilege('aion_app', t, 'SELECT')
      OR has_table_privilege('aion_app', t, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_any_column_privilege('aion_app', t, 'INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'Incorrect effective read-only auth ACL for %', t;
    END IF;
  END LOOP;
  -- Binding history (0022, 0024) is admin evidence: the app has no access at all.
  FOREACH v IN ARRAY ARRAY['connector', 'principal'] LOOP
  t := format('aion_auth.%s_binding_history', v)::regclass;
  IF has_table_privilege('aion_app', t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege('aion_app', t, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'Unexpected aion_app access to %', t;
  END IF;
  IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O'
        AND tgrelid IN (t, format('aion_auth.%s_bindings', v)::regclass)) <> 3 THEN
    RAISE EXCEPTION '% binding version/history triggers are missing or disabled', v;
  END IF;
  END LOOP;
  -- Music Label (0025) and CRM (0026): member list and history are out of the app's reach; the
  -- records are behind row-level security with no delete.
  FOREACH t IN ARRAY ARRAY['aion_auth.label_members'::regclass, 'aion_auth.label_history'::regclass, 'aion_auth.crm_members'::regclass, 'aion_auth.crm_history'::regclass] LOOP
    IF has_table_privilege('aion_app', t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_any_column_privilege('aion_app', t, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'Unexpected aion_app access to %', t;
    END IF;
  END LOOP;
  FOREACH v IN ARRAY ARRAY['label_state', 'label_artists', 'label_releases', 'label_agreements', 'label_earnings', 'crm_state', 'crm_records'] LOOP
    t := format('public.%s', v)::regclass;
    IF NOT has_table_privilege('aion_app', t, 'SELECT') OR NOT has_table_privilege('aion_app', t, 'INSERT') OR NOT has_table_privilege('aion_app', t, 'UPDATE')
      OR has_table_privilege('aion_app', t, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = t)
      OR (SELECT count(*) FROM pg_policy WHERE polrelid = t) <> 3 THEN
      RAISE EXCEPTION 'Incorrect shared record access for %', t;
    END IF;
  END LOOP;
END $fixture$;
SELECT 'phase-one exact migration checksums, append-only ACL/RLS, and auth grants verified' AS proof;
