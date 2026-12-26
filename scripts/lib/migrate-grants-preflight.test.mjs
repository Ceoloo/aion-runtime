// Compile Runtime before this test. Spawn its real migration entrypoint in a
// separate temporary directory with a synthetic, unreachable loopback URL.
// Neither case should progress to the Data layer or open a DB connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
for (const [name, sql] of [['missing', null], ['empty', '   \n']]) {
  test(`migration entrypoint refuses ${name} grants before Data access`, () => {
    const dir = mkdtempSync(resolve(root, '.migrate-grants-fixture-'));
    try {
      const entry = resolve(dir, 'migrate.js');
      copyFileSync(resolve(root, 'dist/migrate.js'), entry);
      copyFileSync(resolve(root, 'dist/database-tls.js'), resolve(dir, 'database-tls.js')); // its only local import
      if (sql !== null) {
        mkdirSync(resolve(dir, 'sql'));
        writeFileSync(resolve(dir, 'sql/grants.sql'), sql);
      }
      const r = spawnSync(process.execPath, [entry], {
        cwd: dir, encoding: 'utf8', timeout: 5000,
        env: { PATH:process.env.PATH, AION_ENVIRONMENT:'local', DATABASE_SSL:'false',
          MIGRATION_DATABASE_URL:'postgresql://fixture:fixture@127.0.0.1:1/aion_data' },
      });
      assert.ifError(r.error);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /"message":"grants_sql_missing_or_empty"/);
      assert.doesNotMatch(r.stdout, /applying_migrations|applying_grants|grants_complete/);
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
}
