# Runbook: upgrade the database for Runtime #84 and #86

The upgrade adds database migrations and changes no existing row. A person runs
these steps; agents do not deploy or open a shell on the live host.

**Do it once, for both.** #86 contains #84 and adds the shared Music Label tables.

| Releasing | `BRANCH` | Data | Migrations afterward |
|---|---|---|---|
| #84, #86 and the shared CRM records | `feat/crm-records` | the commit pinned in `scripts/setup-deps.mjs` | 25 (0001–0020, 0022–0026) |
| **#84 and #86 together** | `feat/music-label` | `218379d` | 24 (0001–0020, 0022–0025) |
| #84 alone | `chore/pin-data-main` | `ade6820` | 23 (0001–0020, 0022–0024) |

Use the same choice in every step. The checks in each branch match only its own
database, so mixing them fails. `0021` is reserved and is meant to be missing.

**The way back depends on the version running now.** Migrations only go forward.

| Running now | If the upgrade must be reversed |
|---|---|
| Runtime `main` (Data `66f7f9c`) | Put the old image back. The database stays upgraded. |
| `execution-platform-v0.2.2` | The old image **cannot** run on the upgraded database. It reports healthy but saves nothing. The database must be restored too. |

## 0. Find out what you have

    gh variable list -R Ceoloo/aion-infra | grep GCP_

If `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_CI_SERVICE_ACCOUNT_STAGING` are both
set, a push to `aion-infra` `main` can deploy GCP staging: hold those pushes and
read [GCP staging](#gcp-staging). Otherwise there is no GCP staging, and step 2 is
the rehearsal.

On the VPS, as root, write down the version running now:

    RT=$(docker ps -q --filter label=com.docker.compose.service=aion-runtime)
    docker inspect -f '{{.Config.Image}}' "$RT"; docker exec "$RT" printenv GIT_SHA

## 1. Back up, then prove the backup restores

    STAMP=$(date -u +%Y%m%d_%H%M%S); echo "$STAMP"
    /opt/aion-backup/bin/backup-aion-runtime.sh daily "$STAMP"
    /opt/aion-backup/bin/restore-test-aion-runtime.sh "$STAMP" daily

`daily` backups are kept for 30 days; `db` ones only for 48 hours. The restore test
needs the backup decryption key (`aion-infra` `docs/offhost-key-custody.md`).
**Stop if either command fails.**

## 2. Rehearse on a throwaway copy

With about 2.5 GB of memory free (`free -h`):

    BRANCH=feat/music-label      # or chore/pin-data-main, for #84 alone
    git clone -b "$BRANCH" https://github.com/Ceoloo/aion-runtime /root/rt-upgrade
    cd /root/rt-upgrade && docker build -t aion-runtime:rehearsal .
    NEW_IMAGE=aion-runtime:rehearsal scripts/ops/rehearse-data-upgrade.sh

It only reads the live database. It copies it into a temporary container with no
network, upgrades the copy, runs real commands and an approval on it with the new
and the old Runtime, then deletes it. If the copy runs out of room, set `COPY_SIZE=2g`.

The upgrade line must end in the number of migrations from the table above.

- **`RESULT: rehearsal passed`:** continue with step 3A. Keep any `NOTE` lines.
- **The only `FAIL` is `NO WAY BACK by image`:** expected from `v0.2.2`. Use step 3B.
- **Any other `FAIL`:** stop.

## 3. Upgrade

The VPS is the live system, so this is a production deploy and needs your approval.
First merge #84, then #86 into `main` (GitHub must show `main` as its base), and wait
for `main` CI to publish the image. Merging alone does not change the VPS. Below,
`<merge commit>` is the last one merged: #86's, or #84's if you release it alone.

**3A. The old image works on the upgraded database.** Run the `deploy-vps` workflow
in `aion-infra` with `runtime_image` = `ghcr.io/ceoloo/aion-runtime:<merge commit>`
and `git_sha` = that commit. It migrates first; if that fails, the old Runtime keeps
serving. One migration locks `executions` for about 0.1 s at 100,000 rows.

**3B. It does not (`v0.2.2`).** Use a short maintenance window, so that going back
loses no work:

    cd /opt/aion && docker compose stop aion-runtime
    (umask 077; docker exec aion-postgres-1 pg_dump -U postgres -d aion_data -F c > /root/pre-upgrade.dump)
    ls -l /root/pre-upgrade.dump      # must not be empty

Then run `deploy-vps` as in 3A, and do step 4 **before** letting real work back in.

## 4. Check afterward

1. The deploy job is green.
2. Checksums and permissions, from `/root/rt-upgrade`. No error is a pass:

       docker exec -i aion-postgres-1 psql -U postgres -d aion_data \
         -v ON_ERROR_STOP=1 -qAt < scripts/fixtures/phase1-runtime-candidate-acl.sql

3. **Submit one harmless command and see it saved.** Do not accept a green health
   check alone.
4. **With #86, Music Label stays off.** Nobody can see a label until someone sets
   `AION_MUSIC_LABEL_ENABLED=true` and adds members. Do that later, as its own
   change: `docs/music-label.md`. The shared CRM records work the same way, with
   `AION_CRM_RECORDS_ENABLED=true`: `docs/crm-records.md`.
5. Watch the Runtime log for 30 minutes. When you no longer need a way back, delete
   `/root/rt-upgrade` and `/root/pre-upgrade.dump`.

## 5. Roll back

**The migration failed partway:** each migration is saved separately, so earlier ones
stay. From 3A the old Runtime keeps serving; read the migrate log before retrying.
From 3B treat the database as upgraded and do the 3B rollback below.

**From 3A:** run `deploy-vps` with the image and commit from step 0. If the rehearsal
noted that the old migrate step *loosens permissions*, then run:

    cd /opt/aion
    export MIGRATION_DATABASE_URL="$(sed -n 's/^MIGRATION_DATABASE_URL=//p' .env)"
    AION_IMAGE=ghcr.io/ceoloo/aion-runtime:<merge commit> docker compose run --rm \
      --no-deps -e MIGRATION_DATABASE_URL aion-runtime node dist/migrate.js
    unset MIGRATION_DATABASE_URL

The Music Label tables stay after an image rollback. The older Runtime ignores them,
so labels saved there are kept but can't be opened until you upgrade again.

**From 3B:** put the database and the image back together. Anything saved after the
upgrade stays only in `aion_data_upgraded`.

    cd /opt/aion && docker compose stop aion-runtime
    PG="docker exec -i aion-postgres-1"
    $PG createdb -U postgres -O aion_migrator aion_data_restored
    $PG pg_restore -U postgres -d aion_data_restored --exit-on-error < /root/pre-upgrade.dump
    $PG psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
      -c 'ALTER DATABASE aion_data RENAME TO aion_data_upgraded' \
      -c 'ALTER DATABASE aion_data_restored RENAME TO aion_data'

Stop if any command fails. Then set `AION_IMAGE` and `GIT_SHA` in `.env` to the
values from step 0, run `docker compose up -d aion-runtime`, and repeat step 4.3.

**Watch for this:** if a deploy fails its health check, `deploy-vps` puts the old
image back by itself and may call it healthy. From `v0.2.2` that is not a working
system. Do the 3B rollback.

## GCP staging

**Blocked until `aion-infra` #32 is merged and applied.** The migrate job would refuse
the database's certificate, and it stops before changing anything. Runtime can now
check that certificate (#85, already in `main`), but `aion-infra` has to pass it in.
Neither part has been tried on real Cloud SQL.

Once fixed: back up `aion-staging-pg`; restore the backup to a **new** instance
(never over staging); migrate and check that copy; run `deploy-gcp` with `target`
staging and an explicit `runtime_image` (blank means the newest `main`); do step 4;
delete the copy, which is billed until you do.

    gcloud sql backups restore <BACKUP_ID> --backup-instance=aion-staging-pg \
      --restore-instance=aion-staging-pg-rehearsal

Never copy production data into GCP staging (`aion-infra` `docs/environments.md`).

## What has been tested

- **Tested in containers**, with locally built stand-ins for the published images and
  small databases filled by each version's own proof run: the rehearsal from `main`
  and from `v0.2.2`; the 3B database restore, after which `v0.2.2` passed its full
  approval flow; and that the rehearsal fails for a wrong image and for a migration
  that edits rows, and leaves the source database unchanged.
- **With the Music Label tables**, on a local PostgreSQL 16 without containers: from
  `main` (15 migrations) to 24, twice; every existing row unchanged; checksums and
  permissions as expected; commands and an approval on the new Runtime, then on the
  old one; the old migrate step kept permissions; and a backup of the upgraded
  database restored. `v0.2.2` was not tried again with these tables.
- **Not run:** anything on the VPS or in Google Cloud. Those commands come from
  `aion-infra` and Google's documentation. Which version the VPS runs is not known
  here; step 0 finds out.
