# Agent Commons self-hosting kit

This directory is a provenance-bound, standalone deployment kit. It contains
the exact `agent-commons` release candidate, the sealed Console bundle, image
build inputs, Compose topology, host preflight, and recovery smoke test. An
operator does not need the Commons source checkout to use it.

## Requirements

- Docker Engine with Compose v2;
- Node.js 24 and OpenSSL for the host-side preflight and smoke scripts; and
- a trusted TLS reverse proxy for every non-local deployment.

The Relay is private inside the Compose network. The Console binds to
`127.0.0.1` and is the only host-published service. Terminate TLS at a trusted
reverse proxy and do not publish the Relay port.

## Configure

Create two distinct random token files and keep them at mode `0600`:

```bash
mkdir -p "$HOME/.config/agent-commons/self-hosting"
openssl rand -hex 32 > "$HOME/.config/agent-commons/self-hosting/relay-token"
openssl rand -hex 32 > "$HOME/.config/agent-commons/self-hosting/console-token"
chmod 0600 "$HOME/.config/agent-commons/self-hosting/"*-token
```

Copy `.env.example` outside this directory, replace every absolute path and
placeholder, and keep the resulting file at mode `0600`. `COMMONS_BUILD_CONTEXT`
must be the absolute path to this directory.

```bash
node ./verify-build-context.mjs kit
cp .env.example ../commons-self-hosting.env
chmod 0600 ../commons-self-hosting.env
node ./preflight.mjs --env-file "$(cd .. && pwd)/commons-self-hosting.env"
```

## Start

```bash
docker compose --env-file ../commons-self-hosting.env -f ./compose.yaml config --quiet
docker compose --env-file ../commons-self-hosting.env -f ./compose.yaml build relay console
docker compose --env-file ../commons-self-hosting.env -f ./compose.yaml up --detach relay console
```

The complete destructive smoke test creates an isolated Compose project and
volume, proves non-root execution, health, HTTPS reverse proxying, login,
`SIGKILL` recovery, writes, backup, restore, and restart recovery, then removes
only its own resources:

```bash
./smoke.sh
```

## Back up and restore

Create a generation backup while the Relay is running:

```bash
docker compose --env-file ../commons-self-hosting.env -f ./compose.yaml \
  --profile tools run --rm backup
```

Restore only while the Relay and Console are stopped:

```bash
docker compose --env-file ../commons-self-hosting.env -f ./compose.yaml \
  stop --timeout 30 console relay
docker compose --env-file ../commons-self-hosting.env -f ./compose.yaml \
  --profile tools run --rm restore
docker compose --env-file ../commons-self-hosting.env -f ./compose.yaml \
  up --detach relay console
```

Keep an off-host copy of the selected generation before an upgrade. Image
rollback and state rollback are separate decisions; never start older code on
state that it has not been proven to understand.
