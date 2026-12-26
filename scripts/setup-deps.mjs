#!/usr/bin/env node
/**
 * Vendor the AION workload the reference host runs on.
 *
 * The reference runtime builds against the REAL @aion/core and @aion/data
 * packages (not copies), exactly as aion-data builds against the real @aion/core
 * (aion-data/scripts/setup-core.mjs; aion-docs dependency-rules #4 — canonical
 * contracts are never forked). Neither package is published to a registry, so we
 * vendor them: clone the pinned commits, build, and link via file: deps.
 *
 * aion-core is pinned to the SAME commit aion-data pins (kept in sync), so the
 * runtime, Data, and Core all agree on one contract surface.
 *
 * Idempotent. Skip with AION_SKIP_DEPS_SETUP=1 when vendor/ is pre-provisioned.
 */
import { execSync } from 'node:child_process';
import { existsSync, rmSync, cpSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE_REPO = process.env.AION_CORE_REPO ?? 'https://github.com/Ceoloo/aion-core';
const DATA_REPO = process.env.AION_DATA_REPO ?? 'https://github.com/Ceoloo/aion-data';
const SENTINEL_REPO = process.env.AION_SENTINEL_REPO ?? 'https://github.com/Ceoloo/AION-SENTINEL';
// Platform-aligned pins: Core and Data on one reachable lineage. CORE_REF must
// equal aion-data/scripts/setup-core.mjs CORE_REF and aion-products'
// scripts/setup-core.sh CORE_SHA — one contract surface across the system.
// (Replaces the orphaned core 72294ec + side-branch data 60ff3d2 + the
// revenue_sessions overlay; aion-data's runner reconciles DBs migrated on that
// old lineage — see aion-data/migrations/README.md.)
const CORE_REF = process.env.AION_CORE_REF ?? '7eca6a208224fda0de00e8549ba73d3542b2f2bb';
const DATA_REF = process.env.AION_DATA_REF ?? 'ade68200ee2c1d27065f61dd3410bade49abbaaa';
// Sentinel v0.2 provides verified Keycloak JWT parsing; Runtime remains the
// authoritative gateway. The pinned source is reviewed alongside this PR.
const SENTINEL_REF = process.env.AION_SENTINEL_REF ?? 'b2ff8d26e0a0c2ed3265bb72440f346fc15d80b7';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vendor = resolve(root, 'vendor');

function run(cmd, cwd) {
  console.log(`[setup-deps] $ ${cmd}`);
  execSync(cmd, { cwd, stdio: 'inherit' });
}

// A built artifact alone is not proof of the requested contract version.
function currentHead(dir) {
  try { return execSync('git rev-parse HEAD', { cwd: dir, stdio: ['ignore','pipe','ignore'] }).toString().trim(); }
  catch { return undefined; }
}
function main() {
  if (process.env.AION_SKIP_DEPS_SETUP) {
    console.log('[setup-deps] AION_SKIP_DEPS_SETUP set — skipping.');
    return;
  }

  mkdirSync(vendor, { recursive: true });
  const coreDir = resolve(vendor, 'aion-core');
  const dataDir = resolve(vendor, 'aion-data');

  // ── aion-core ──────────────────────────────────────────────────────────
  const refreshCore = !existsSync(resolve(coreDir, 'dist', 'index.js')) || currentHead(coreDir) !== CORE_REF;
  if (refreshCore) {
    rmSync(coreDir, { recursive: true, force: true });
    run(`git clone --quiet ${CORE_REPO} "${coreDir}"`, vendor);
    // Pin may not be on the default branch tip — fetch the SHA explicitly.
    run(`git fetch --quiet origin ${CORE_REF}`, coreDir);
    run(`git checkout --quiet ${CORE_REF}`, coreDir);
    run('npm install --no-audit --no-fund --loglevel=error', coreDir);
    run('npm run build', coreDir);
  }

  // ── aion-data (needs core vendored into ITS vendor dir) ──────────────────
  if (refreshCore || !existsSync(resolve(dataDir, 'dist', 'index.js')) || currentHead(dataDir) !== DATA_REF || currentHead(resolve(dataDir, 'vendor', 'aion-core')) !== CORE_REF) {
    rmSync(dataDir, { recursive: true, force: true });
    run(`git clone --quiet ${DATA_REPO} "${dataDir}"`, vendor);
    run(`git fetch --quiet origin ${DATA_REF}`, dataDir);
    run(`git checkout --quiet ${DATA_REF}`, dataDir);
    // Reuse the already-built core so data links the same contract build.
    mkdirSync(resolve(dataDir, 'vendor'), { recursive: true });
    cpSync(coreDir, resolve(dataDir, 'vendor', 'aion-core'), { recursive: true });
    run('AION_SKIP_CORE_SETUP=1 npm install --no-audit --no-fund --loglevel=error', dataDir);
    run('npm run build', dataDir);
  }

  // ── aion-sentinel — verified OIDC library, NOT a second gateway ────────
  const sentinelDir = resolve(vendor, 'aion-sentinel');
  if (!existsSync(resolve(sentinelDir, 'src', 'index.mjs')) || currentHead(sentinelDir) !== SENTINEL_REF) {
    rmSync(sentinelDir, { recursive: true, force: true });
    run(`git clone --quiet ${SENTINEL_REPO} "${sentinelDir}"`, vendor);
    run(`git fetch --quiet origin ${SENTINEL_REF}`, sentinelDir);
    run(`git checkout --quiet ${SENTINEL_REF}`, sentinelDir);
    run('npm ci --ignore-scripts --no-audit --no-fund', sentinelDir);
  }

  console.log('[setup-deps] vendor/aion-core + vendor/aion-data + vendor/aion-sentinel ready.');
}

main();
