# Relay container

`deploy/container/Dockerfile` builds the published `agent-commons` tarball into
a non-root Node.js 24 Relay image. The image runs as `node`, stores all durable
state under `/home/node/.commons`, exposes port 8766, and includes an HTTP
health check.

The default base image is pinned by version and manifest digest. Builders may
override `NODE_IMAGE` for an approved internal registry without changing the
Dockerfile.

## Build from a candidate tarball

Create a minimal build context containing exactly the Dockerfile and the npm
candidate renamed to `agent-commons.tgz`:

```bash
mkdir -p .cache/container
npm pack --workspace agent-commons --pack-destination .cache/container
cp deploy/container/Dockerfile .cache/container/Dockerfile
mv .cache/container/agent-commons-*.tgz .cache/container/agent-commons.tgz
docker build -f .cache/container/Dockerfile -t agent-commons-relay:0.5.0-alpha.0 .cache/container
```

Release automation must use the already verified candidate tarball rather
than running a second source build.

## Run

Store secrets in a private environment file rather than in the image or shell
history:

```text
COMMONS_RELAY_TOKEN=<team-token>
COMMONS_CONSOLE_TOKEN=<console-token>
COMMONS_WORKSPACE_ID=team-workspace
COMMONS_WORKSPACE_NAME=Team Workspace
```

Set the file mode to `0600`, then run the Relay with a persistent named volume:

```bash
docker run --detach \
  --name agent-commons-relay \
  --env-file ./commons-relay.env \
  --publish 127.0.0.1:8766:8766 \
  --volume agent-commons-data:/home/node/.commons \
  agent-commons-relay:0.5.0-alpha.0
```

Terminate TLS and external access policy at a trusted reverse proxy. Do not
publish port 8766 directly to an untrusted network. The Relay bearer token is
a team trust boundary, not per-Agent authorization.

Verify health and the non-root runtime:

```bash
curl --fail http://127.0.0.1:8766/health
docker inspect --format '{{.Config.User}}' agent-commons-relay
```

Back up the persistent volume and test restoration before a new team deployment
or an upgrade of an existing TypeScript Relay. Building this image does not
authorize npm publication, image publication, deployment to T54 infrastructure,
or replacement of any Python Relay.
