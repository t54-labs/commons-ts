# Self-hosting Commons

This guide runs the standalone TypeScript Relay and Console for an independent
team. It does not migrate or replace T54 production infrastructure. Publication,
registry upload, and deployment remain separate approval-gated actions.

## Architecture and trust boundary

The stack contains two long-running non-root containers and one durable volume:

```text
Browser -> trusted TLS reverse proxy -> 127.0.0.1:8080 Console
                                             |
                                             +-> private Docker network -> Relay:8766 -> /data
```

The Console serves the prebuilt static application and streams same-origin
`/v1/*` requests to the Relay. The Relay has no published host port. Agent
clients use the Relay token; browser operators use a different Console token to
obtain an HTTP-only session cookie. The Console container receives neither
token.

The named volume stores:

```text
/data/relay/relay.db
/data/relay/relay.db.maintenance-mutex.db
/data/backups/relay.db
/data/backups/relay.db.generations/generation-*.sqlite3
```

`/data/backups/relay.db` is a small generation manifest. A usable backup is the
manifest together with its `.generations` directory. Backups in the same volume
protect upgrades and operator mistakes, but not volume loss; snapshot or export
the complete volume to independent storage according to the host platform.

## Prerequisites

- Docker Engine with the Docker Compose plugin.
- Node.js 24 and npm 11.19.0 for the repository build and verification tools.
- A clean source commit and its exact retained `agent-commons` release candidate.
- Two different high-entropy token files in a private operator directory.
- A trusted reverse proxy with TLS before any non-local access.

Repository tests and context assembly are local and do not require network
access when dependencies are already installed. The first image build may need
the pinned Node base image and exact npm dependencies from a registry or an
approved cache/mirror.

## Retain and verify the exact package candidate

Produce one reproducible candidate outside the repository and keep its checksum
next to it:

```bash
RC_DIRECTORY="$(mktemp -d "${TMPDIR:-/tmp}/agent-commons-rc.XXXXXX")"
npm run check:release:candidate \
  --workspace @agent-commons/repository-tools -- \
  --output-dir "$RC_DIRECTORY" --json
(cd "$RC_DIRECTORY" && shasum -a 256 --check SHA256SUMS)
```

Build the Console static bundle from the same clean commit, then seal it with a
source-bound artifact manifest before assembling the image context:

```bash
npm run build:console
CONSOLE_ARTIFACT_PARENT="$(mktemp -d "${TMPDIR:-/tmp}/agent-commons-console.XXXXXX")"
CONSOLE_ARTIFACT_DIRECTORY="$CONSOLE_ARTIFACT_PARENT/console-artifact"
node deploy/self-hosting/prepare-context.mjs \
  --prepare-console \
  --console-dist apps/console/dist \
  --output-dir "$CONSOLE_ARTIFACT_DIRECTORY"

CONTEXT_PARENT="$(mktemp -d "${TMPDIR:-/tmp}/agent-commons-context.XXXXXX")"
CONTEXT_DIRECTORY="$CONTEXT_PARENT/build-context"
node deploy/self-hosting/prepare-context.mjs \
  --candidate-dir "$RC_DIRECTORY" \
  --console-dist "$CONSOLE_ARTIFACT_DIRECTORY" \
  --output-dir "$CONTEXT_DIRECTORY"
(cd "$CONTEXT_DIRECTORY" && shasum -a 256 --check SHA256SUMS)
```

The first assembler invocation independently rebuilds the Console from the
selected source and accepts the supplied bundle only when every byte matches;
it then writes `CONSOLE-ARTIFACT.json`. The second invocation verifies that
manifest together with `SHA256SUMS` and `RELEASE-CANDIDATE.json`, then requires
the current source checkout to be clean and to match the candidate's commit,
tree, and lockfile digest. It rejects a changed tarball, mismatched source,
malformed manifest, symlinked Console asset, existing output path, or output
inside the source repository. It records both candidate manifests, the package
digest, source identity, and every Console file digest in
`artifact-manifest.json`. Image builds consume these retained bytes; they do
not rebuild the package from the source directory.

## Create private secrets and configuration

Create two separate files. Do not place token values in `.env`, Compose YAML,
shell history, image build arguments, or Git:

```bash
SECRETS_DIRECTORY="$HOME/.config/agent-commons/self-hosting"
install -d -m 0700 "$SECRETS_DIRECTORY"
openssl rand -hex 32 > "$SECRETS_DIRECTORY/relay-token"
openssl rand -hex 32 > "$SECRETS_DIRECTORY/console-token"
chmod 0600 "$SECRETS_DIRECTORY/relay-token" "$SECRETS_DIRECTORY/console-token"
if cmp -s "$SECRETS_DIRECTORY/relay-token" "$SECRETS_DIRECTORY/console-token"; then
  echo "Relay and Console tokens must differ" >&2
  exit 1
fi
```

Create an operator-only environment file from
`deploy/self-hosting/.env.example`, replace every absolute path, and keep mode
0600:

```bash
cp deploy/self-hosting/.env.example ./commons-self-hosting.env
chmod 0600 ./commons-self-hosting.env
```

`COMMONS_RELAY_TOKEN_FILE` and `COMMONS_CONSOLE_TOKEN_FILE` point to the files;
they never contain the secrets themselves. `COMMONS_BUILD_CONTEXT` points to
the prepared context, not the source checkout.

## Build and start

Validate interpolation before creating containers:

```bash
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml config --quiet
```

Build both exact images, then start the private stack:

```bash
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml build relay console
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml up --detach relay console
```

The Relay image installs only `agent-commons.tgz` from the prepared context.
The Console image copies only the prepared static bundle and server. Both images
declare `USER node`; Compose additionally fixes the runtime identity to
`1000:1000`, drops all capabilities, enables `no-new-privileges`, and mounts a
read-only root filesystem with bounded temporary storage.

Open `http://127.0.0.1:8080/app/` unless `COMMONS_CONSOLE_PORT` was changed.
Check both liveness and dependency-aware readiness:

```bash
curl --fail http://127.0.0.1:8080/healthz
curl --fail http://127.0.0.1:8080/readyz
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml ps
```

`/healthz` proves that the Console process can answer. `/readyz` is successful
only when the Console can reach a ready Relay and its database. The Relay's own
`/health` and `/ready` remain available only on the private Docker network.

## TLS reverse proxy

Keep the Compose port bound to `127.0.0.1`. Publish only a trusted reverse
proxy, terminate TLS there, and overwrite forwarded headers rather than trusting
client-supplied values. The proxy must preserve streaming for Console SSE:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 1h;
}
```

Use a valid certificate, redirect HTTP to HTTPS, apply host-level access policy
when required, and set HSTS only after HTTPS is confirmed for the final domain.
Do not proxy port 8766 directly to an untrusted network. The forwarded HTTPS
signal lets the Relay issue a Secure Console session cookie.

## Backup

The backup command is online-safe. It asks SQLite for a consistent copy,
verifies integrity, publishes an immutable generation, then atomically replaces
the manifest. The Relay lifetime and online backups hold a shared maintenance
mutex, so they can run together while excluding restore:

```bash
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml \
  --profile tools run --rm backup
```

The command uses the same RelayStore backup path as the running service. The
JSON result identifies the manifest, immutable generation, SHA-256, size,
integrity result, and `backup_status`. A successful backup records the same
`last_success_at` timestamp in the source Relay database and the verified
generation, so operational status reports the backup as current. Retain that
evidence and copy both the manifest and its generation directory off the host.
Never use a raw file copy of the live `relay.db` as a backup.

## Restore

Restore requires a quiescent destination. Stop both services, run the verified
restore, and only then restart:

```bash
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml stop --timeout 30 console relay
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml \
  --profile tools run --rm restore
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml up --detach relay console
curl --fail http://127.0.0.1:8080/readyz
```

The restore command resolves and verifies the generation manifest, checks
SQLite integrity, rejects a busy destination or live sidecars, and atomically
publishes the restored database. Restore holds the exclusive maintenance mutex
for the complete operation. A Relay startup cannot cross that boundary: it
waits for the mutex or fails closed without opening the destination. The mutex
is a private SQLite lock, so an exited or crashed process releases ownership
without leaving a stale lockfile. Never delete a live `-wal` or `-shm` file to
force restoration. The maintenance containers wait at most five seconds for
this boundary by default, then fail with an actionable busy error instead of
racing a live process.

Rehearse this flow on a copied volume before every upgrade. Keep the previous
image digests, complete backup generation, operator, maintenance window, abort
thresholds, and observed recovery time with the upgrade record.

## Backup retention and pruning

Commons does not delete backup generations automatically. Automation cannot
know the team's off-host retention, legal hold, or rollback window. Define a
host policy that retains at least the generation named by the current manifest,
the pre-upgrade generation, and one independently copied off-host generation.

Prune only during a recorded maintenance window after all of the following are
true:

1. the current manifest and every retained generation pass checksum and SQLite
   integrity verification;
2. the pre-upgrade generation has been copied to storage outside the Docker
   volume;
3. no backup or restore command is running;
4. the candidate generation is not named by any retained manifest or rollback
   record; and
5. a second operator has reviewed the exact generation paths.

Do not prune with an unreviewed wildcard and never delete the current manifest
generation. Record each removed generation digest, size, timestamp, operator,
and governing retention rule.

## Rollback procedure

An image rollback and a state rollback are different operations. Never start an
older image against a database that it has not been proven to understand.

1. Stop Console and Relay and retain failure logs plus the current volume.
2. Select the exact previously accepted image digests and npm tarball.
3. If the failed version changed durable state, restore the verified
   pre-upgrade generation into a copied or stopped destination. Do not attempt
   to reverse schema changes in place.
4. Start the previous Relay image against the restored destination, then start
   Console and verify readiness, audit integrity, Agent discovery, one message,
   and one fenced lease lifecycle.
5. Roll clients back to the retained exact tarball only when protocol support
   requires it. Refresh the bundled Skill and runtime adapters, restart Agent
   sessions, and verify command resolution.
6. Preserve the failed volume and evidence until the incident review closes.

Practice both image-only and image-plus-state rollback before the adoption
window. A successful container restart is not sufficient rollback evidence.

## Graceful stop and restart

Compose allows 30 seconds after `SIGTERM`. The Relay stops accepting requests,
closes SSE streams, closes SQLite, and exits. The Console stops accepting new
connections and closes active upstream streams. A normal stop must report exit
code 0:

```bash
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml stop --timeout 30 console relay
docker compose \
  --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml ps --all
```

Use `docker compose up --detach relay console` to restart against the same
named `/data` volume.

## Migrate an earlier prerelease volume

Early TypeScript container drafts mounted the Commons home at
`/home/node/.commons`. The new image mounts that same logical directory at
`/data`. Perform a one-time copy only while the old Relay is stopped. Do not
move or modify the old volume; it is the rollback point.

First stop the old container and identify its volume:

```bash
docker stop agent-commons-relay-old
OLD_VOLUME=agent-commons-old-data
NEW_VOLUME=agent-commons_commons_data
```

Initialize the new volume with the new image's non-root `/data` ownership, then
copy the old volume contents as UID/GID 1000:

```bash
docker run --rm \
  --volume "$NEW_VOLUME:/data" \
  --entrypoint node \
  "$COMMONS_RELAY_IMAGE" \
  -e 'require("node:fs").accessSync("/data", require("node:fs").constants.W_OK)'
docker run --rm \
  --user 1000:1000 \
  --volume "$OLD_VOLUME:/legacy:ro" \
  --volume "$NEW_VOLUME:/data" \
  --entrypoint sh \
  "$COMMONS_RELAY_IMAGE" \
  -c 'test -z "$(find /data -mindepth 1 -maxdepth 1 -print -quit)" && cp -a /legacy/. /data/'
```

If the old deployment used a bind mount, mount that directory at `/legacy:ro`
instead. Confirm that `/data/relay/relay.db` exists, then start the new Compose
stack and validate readiness, Agent discovery, audit verification, and a real
backup/restore rehearsal. Retain the untouched old volume and old image until
the adopter's rollback window closes.

## Focused container smoke

The smoke runner builds both images from a prepared context, starts an isolated
Compose project, verifies non-root identities, confirms that Relay has no host
port, authenticates a Console session, writes one durable message before the
backup and another after it, performs graceful stop and restore, then proves
that the first message returned while the second did not. It also checks restart
readiness and a final zero-exit stop. It deletes only its temporary project and
volume:

```bash
deploy/self-hosting/smoke.sh "$CONTEXT_DIRECTORY"
```

This is a local release-candidate test. It does not push images, publish npm,
deploy a Relay, alter T54 production, or run GitHub Actions.
