# Upgrading a self-hosted installation

New Compose installations use PostgreSQL 19 with pgvector, Redis 8, RustFS and the Node 26 application image. Existing installations can upgrade the application independently. Keep the current PostgreSQL major version pinned until you have a verified database backup and a fresh target volume.

## Cloud home directory

Before the first deployment with migration `0007`, save and close active terminals, finish active runs and stop **all** previous app replicas and workers. Keep backups of PostgreSQL, object storage and the encryption key together. Start a single upgraded replica and wait for readiness before starting the others. Avoid mixed application versions while the storage layout changes.

The first startup queues existing personal file roots once. It moves `skills/` to `.ovo/skills/`, verifies every object before deleting the original, preserves folder identities and retires old runtime and archive state. Ordinary files that previously occupied reserved paths are kept under a unique `Recovered-…` directory. Older private files outside the environment roots stay in the encrypted checkpoint under `.local/share/ovo/recovered-home/`. Existing additional roots keep their authorizations and mounts.

Allow extra startup time and spare storage for copies. A retry resumes the pending migration. If two versions conflict the migration stops with both objects intact. Review both versions before retrying. To roll back across this boundary, restore the matching database and object backups with the old image, and discard runtime and archive caches. New installations have no legacy data to move.

## One disk allowance

Set `OVO_COMPUTER_DISK_MB=2048` for a 2 GiB disk shared across each owner’s files, skills and last saved environment. Existing data is retained. A write that increases usage above the limit is rejected. An owner can still shrink or remove files. Check existing usage before reducing the limit.

For compatibility, if the new setting is absent, OvO uses the larger positive configured value of `OVO_WORKSPACE_QUOTA_MB` and `OVO_COMPUTER_HOME_MB`, or 2048 if neither is set. An old home limit of zero disables environment persistence unless `OVO_PERSIST_COMPUTER_HOME` is set explicitly. The node’s writable layer and temporary filesystem still need their own capacity limits.

## Protect existing installations

1. Save the previous image tags, Compose project name and volume names. Use a maintenance window for the first cutover. Drain running tasks, finish pending approvals and allow idle computers to save. Stop **all** old app replicas before starting the new ones. The new channel coordinator and computer leases use different keys.
2. Back up PostgreSQL and the entire object store, including private environment blocks. Preserve the encryption and signing keys, authentication secret and deployment configuration separately. Losing `OVO_ENCRYPTION_KEY` makes encrypted credentials and personal environments unreadable. Never run the new installation helper over your deployment secrets.
3. For an existing PostgreSQL 17 Compose installation, keep `OVO_POSTGRES_IMAGE=pgvector/pgvector:pg17` or your exact previous image in the private `.env`. Confirm that `OVO_POSTGRES_VOLUME` resolves to the original volume for that installation. The default is `<compose-project>_postgres_data`. Verify with `docker compose --env-file .env -f deploy/docker-compose.yml config --volumes` and `docker volume ls`. Keep any custom data directory and database name.
4. Check the existing Redis persistence and memory policy. Use a private, authenticated Redis service with persistence and `noeviction`. Upgrade storage services using their supported backup and restore procedures. The bundled RustFS service requires a unique access key and secret, also set in the app. Keep the existing bucket and object keys.
5. Run the app with the new image. The first replica applies incremental migrations under a Redis lock. The migration adds shared folder identities, recipient entries, personal environment manifests and the channel inbox. Existing workspace IDs and file prefixes stay valid. Verify `/ready`, file access, sign-in and a controlled task before opening traffic. Bring back the other new replicas.

## Moving the bundled database to PostgreSQL 19

Use a **new volume**. A PostgreSQL 17 data directory cannot be opened by the PostgreSQL 19 server. Keep the source database and dump until recovery has been tested. See the [PostgreSQL upgrade guide](https://www.postgresql.org/docs/current/upgrading.html) and [official container data directory guidance](https://hub.docker.com/_/postgres).

For the single-app Compose example below, run from the repository root in Bash with the old version still pinned. Substitute the correct Compose file and stop all app replicas if using HA. The commands assume one application database and its existing database owner. Back up extra roles and databases separately if needed.

```bash
set -euo pipefail
umask 077
compose=(docker compose --env-file .env -f deploy/docker-compose.yml)
backup=$(mktemp -d)
"${compose[@]}" stop app
"${compose[@]}" exec -T postgres sh -ec \
  'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$backup/database.dump"
"${compose[@]}" exec -T postgres pg_restore --list < "$backup/database.dump" > "$backup/catalog"
test -s "$backup/catalog"
printf 'Backup directory %s\n' "$backup"
```

Copy this directory to private, durable storage. Choose an unused, installation-specific volume name. Change the private `.env` to set `OVO_POSTGRES_IMAGE=pgvector/pgvector:1.0.0-pg19` and `OVO_POSTGRES_VOLUME=<new-volume-name>`. Keep `DATABASE_URL` and the PostgreSQL credentials consistent. In the same shell, run the restore before starting any app replica.

```bash
"${compose[@]}" up -d --wait --no-deps postgres
"${compose[@]}" exec -T postgres sh -ec \
  'pg_restore --exit-on-error --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  < "$backup/database.dump"
"${compose[@]}" exec -T postgres sh -ec \
  'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT count(*) FROM users" -c "SELECT count(*) FROM workspaces"'
```

Compare counts, extension availability and sample records against the source, then start the target application as described above. Keep the original volume detached. If validation fails before reopening traffic, stop the new stack, restore the previous image, volume and configuration, and start the previous stack. If users have already written new data, reconcile the database and object store before switching back. Avoid removing volumes during an upgrade.

For a managed PostgreSQL provider, use its backup, branch and major-upgrade procedures. Run migration checks on an isolated copy. A pooled endpoint does not need a dedicated SQL session for channel leadership. Check the provider's pgvector support and the connection limits for the app pool and pg-boss.

## Sandbox and client rollout

- Upgrade the OpenSandbox server, execd and egress sidecar together to `release-1.3.2`. Rebuild the [sandbox image](../deploy/sandbox/Dockerfile) and point all compatible pool nodes at that image. The new Linux image includes Node, Python, pandas, openpyxl, python-docx and pypdf. Keep the old image available during migration.
- The first personal environment is initialized on demand. Files already committed to S3 are preserved. Changes confined to an old disposable container require an explicit export before retiring that container. Keep the saved environment's Python and system ABI compatible across nodes.
- The [sandbox deployment guide](../deploy/opensandbox/README.md) describes pause retention and writable-layer quotas. An existing storage driver may need separate preparation. Check it before enabling a disk limit.
- Computer tools require an explicit `ovo_target_device`. A pending legacy approval missing an unambiguous target or settings revision needs a fresh decision. Pairing, organization grants and credential ownership are preserved.
- The standalone daemon runs on Node 24+. For a source checkout, use Node 26 LTS or Node 24.15+ on the 24.x line. The Electron build tooling requires the newer 24.x patch level. Run `npm ci` with the checked-in lockfile. The OpenTelemetry SDK and API stay on the compatible lines required by the current Langfuse integration. Check with `npm ls --all` before changing these together.

Scripts referencing additional mounts should read the new `mountPath` from `GET /api/workspaces` once after this upgrade. Paths now include a fixed resource suffix and retain Unicode names. Adding another share with the same name will not change an existing mount.
