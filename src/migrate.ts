/**
 * Migration entrypoint — run by the migration JOB/one-off task (aion-infra §18),
 * a separate execution from the long-running runtime, NEVER by the runtime
 * itself. Each provider profile wires this entrypoint to its own one-off
 * execution primitive (see the providers directory); the code names no provider.
 *
 * It applies aion-data's authoritative migration runner (no second migration
 * system is invented here — §18) using the MIGRATION identity's credential
 * (MIGRATION_DATABASE_URL), then exits. A migration FAILURE exits non-zero so
 * the deployment pipeline halts before the runtime is deployed and the previous
 * runtime is left intact (§46, §63).
 *
 * After schema migrations, it applies the aion-infra privilege grants
 * (sql/grants.sql shipped in the image) through the same migration identity, so
 * the two-role least-privilege model is enforced (aion-data/docs/security.md).
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import pg from 'pg';
import { createDataLayer } from '@aion/data';
import { databaseConnection, databaseTrustFromEnv } from './database-tls.js';

const { Pool } = pg;

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value || value.trim() === '') {
    process.stderr.write(
      `${JSON.stringify({ level: 'error', message: 'config_invalid', reason: `missing ${key}` })}\n`,
    );
    process.exit(1);
  }
  return value as string;
}

function log(level: string, message: string, fields: Record<string, unknown> = {}): void {
  const sink = level === 'error' ? process.stderr : process.stdout;
  sink.write(`${JSON.stringify({ timestamp: new Date().toISOString(), level, service: 'aion-migrate', message, ...fields })}\n`);
}

function resolveMigrationConnection(url: string): ReturnType<typeof databaseConnection> {
  const useSsl = (process.env.DATABASE_SSL ?? 'true') === 'true';
  if (!useSsl) return { connectionString: url, ssl: undefined };
  const environment = process.env.AION_ENVIRONMENT ?? 'local';
  let rejectUnauthorized = true;
  if (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false') {
    if (environment !== 'local') {
      log(
        'error',
        'config_invalid',
        {
          reason:
            'DATABASE_SSL_REJECT_UNAUTHORIZED=false is not allowed outside local',
        },
      );
      process.exit(1);
    }
    rejectUnauthorized = false;
  }
  try {
    return databaseConnection(url, {
      enabled: true,
      rejectUnauthorized,
      ...databaseTrustFromEnv(process.env),
    });
  } catch (err) {
    log('error', 'config_invalid', { reason: err instanceof Error ? err.message : 'invalid database TLS settings' });
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const migrationUrl = requireEnv('MIGRATION_DATABASE_URL');
  const { connectionString, ssl } = resolveMigrationConnection(migrationUrl);

  // Missing or empty packaging must halt before creating a DB connection;
  // never report a successful deployment with skipped privilege enforcement.
  const grantsPath = resolve(dirname(fileURLToPath(import.meta.url)), 'sql', 'grants.sql');
  let grantsSql: string;
  try {
    grantsSql = await readFile(grantsPath, 'utf8');
    if (grantsSql.trim() === '') throw new Error('empty grants SQL');
  } catch {
    log('error', 'grants_sql_missing_or_empty', { path: grantsPath });
    process.exitCode = 1;
    return;
  }

  // ── 1. Apply aion-data's canonical migrations (authoritative) ────────────
  const dl = createDataLayer({
    connectionString,
    applicationName: 'aion-migrate',
    ssl,
  });

  try {
    log('info', 'applying_migrations');
    const results = await dl.migrate();
    const applied = results.filter((r) => r.status === 'applied').length;
    log('info', 'migrations_complete', { applied, total: results.length });

    // Seed Mission 001 Service Catalog v0 (idempotent). Agents invoke these
    // keys — not ad-hoc tools — once Runtime is up.
    log('info', 'seeding_mission_001_catalog');
    const seed = await dl.services.seedMission001();
    log('info', 'mission_001_catalog_ready', {
      inserted: seed.inserted,
      total: seed.total,
    });

    log('info', 'seeding_mission_002_catalog');
    const seed2 = await dl.services.seedMission002();
    log('info', 'mission_002_catalog_ready', {
      inserted: seed2.inserted,
      total: seed2.total,
    });

    log('info', 'seeding_mission_009_catalog');
    const seed9 = await dl.services.seedMission009();
    log('info', 'mission_009_catalog_ready', {
      inserted: seed9.inserted,
      total: seed9.total,
    });
  } catch (err) {
    // A failed migration must STOP the pipeline (§63) — never continue.
    log('error', 'migration_failed', { error: err instanceof Error ? err.message : 'unknown' });
    await dl.close();
    process.exit(1);
    return;
  } finally {
    await dl.close();
  }

  // ── 2. Apply the grants preflighted before any migration writes ─────────────
  const pool = new Pool({
    connectionString,
    application_name: 'aion-migrate-grants',
    ssl,
  });
  try {
    log('info', 'applying_grants');
    await pool.query(grantsSql);
    log('info', 'grants_complete');
  } catch (err) {
    log('error', 'grants_failed', { error: err instanceof Error ? err.message : 'unknown' });
    await pool.end();
    process.exit(1);
    return;
  } finally {
    await pool.end();
  }
}

void main();
