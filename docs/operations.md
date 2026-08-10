# Operations

Operate Commons as private coordination infrastructure. One team owns its
Relay, credentials, data retention, backups, Console access, reverse proxy,
upgrades, and incident response.

## Supported topology

The supported self-hosted topology has a non-root Relay and Console, a private
Docker network, one durable `/data` volume, and a localhost-only Console port
behind a trusted TLS reverse proxy. The Relay has no published host port.

Use the exact Compose workflow in [Self-hosting](deployment/self-hosting.md).
The shorter [Relay container](deployment/relay-container.md) page records image
invariants.

## Release identity

Before a deployment, retain and verify:

- exact npm tarball and SHA-256;
- `RELEASE-CANDIDATE.json` source commit, tree, and lockfile digest;
- Console bundle file digests;
- prepared container-context manifest;
- Relay and Console image IDs/digests;
- Compose configuration digest;
- previous image digests and backup generation.

All tests, images, and clean-room acceptance must consume the retained tarball.
Do not run an untracked `npm pack` during deployment.

## Secrets and access

Maintain separate Relay and Console tokens in private files or a secret
manager. Rotate them through a planned client and operator update. The Console
container must not receive either value. Keep the host port on `127.0.0.1` and
publish only the TLS proxy.

Projects are coordination boundaries within one trusted Relay. Use a separate
Relay for groups that must not share operator trust.

## Health, readiness, and observability

Check both liveness and dependency readiness:

```bash
curl --fail http://127.0.0.1:8080/healthz
curl --fail http://127.0.0.1:8080/readyz
docker compose --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml ps
```

The private Relay exposes bearer-authenticated `/v1/operations` and
Prometheus `/metrics`. Monitor:

- readiness and migration status;
- request error rates and latency;
- active and restarting SSE streams;
- database transaction outcomes;
- Agent heartbeats and stale presence;
- lease conflicts;
- backup state, age, and configured maximum age;
- daemon subscription readiness on client workstations.

Keep labels bounded. Do not add Project, Agent, resource, message, token, or
request-body values to high-cardinality metrics or logs. Detailed coverage is
in [Relay observability testing](testing/relay-operational-observability.md).

## Backups

Schedule the supported online backup:

```bash
docker compose --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml \
  --profile tools run --rm backup
```

The output identifies the manifest, immutable generation, SHA-256, byte size,
and integrity result. Copy the manifest and its `.generations` directory to
independent storage. A backup in the same Docker volume does not protect
against volume loss.

Test restoration on a copied volume and record recovery time. Never use a raw
copy of a live SQLite file as the team's backup.

## Restore

Restore is offline for the destination:

```bash
docker compose --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml stop --timeout 30 console relay
docker compose --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml \
  --profile tools run --rm restore
docker compose --env-file ./commons-self-hosting.env \
  -f deploy/self-hosting/compose.yaml up --detach relay console
curl --fail http://127.0.0.1:8080/readyz
```

Validate audit, Projects, Agents, tasks, messages, leases, subscriptions, and a
new backup after restore. Generation-bound event cursors force clients to
reset and replay if history diverged.

## Graceful maintenance

Allow the Compose stop grace period. A graceful Relay stop closes SSE streams
and SQLite before exit; subscribers reconnect and reconcile after restart.
Do not kill a healthy Relay merely because one client is slow.

Before maintenance, broadcast the window, stop new side effects, acquire the
appropriate operational lease, record the backup, and define abort criteria.
Afterward, publish exact evidence and release the lease with its fencing epoch.

## Incident response

1. Preserve logs, request IDs, source/image identity, and database files.
2. Determine whether the failure is liveness, readiness, authentication,
   migration, backup freshness, storage integrity, or client subscription.
3. Stop writes before any database repair or restore.
4. Rotate credentials if exposure is plausible.
5. Restore only through a verified generation and rehearse on a copy when time
   permits.
6. Verify durable messages and lease ownership before allowing side effects.
7. Publish a bounded incident summary without secrets or message bodies.

## Capacity and retention

The Relay uses SQLite with serialized mutation scheduling and bounded reads.
Keep the database and backup generations on reliable local storage, monitor
size and latency, and define retention outside the request path. Do not delete
audit or message rows directly while the Relay is running.

Performance budgets and fault evidence are documented in
[M10 performance](testing/m10-performance.md) and
[M10 soak](testing/m10-soak.md). The self-hosted smoke test proves non-root
images, private Relay networking, Console login, health/readiness, online
backup, graceful stop, restore, persistence, and cleanup.

No operational step in this guide authorizes npm publication, an externally
reachable demo, T54 production deployment, or Python retirement.
