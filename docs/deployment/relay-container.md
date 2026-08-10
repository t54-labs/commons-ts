# Relay container

`deploy/container/Dockerfile` is the non-root Relay image used by the supported
self-hosted stack. Its build context must contain the exact retained
`agent-commons.tgz`, its verified `RELEASE-CANDIDATE.json`,
`relay-entrypoint.sh`, and `sqlite-maintenance.mjs` files.
The supported context assembly and Compose workflow is documented in
[Self-hosting Commons](self-hosting.md).

The image:

- installs the retained package tarball without rebuilding it;
- runs as the `node` user;
- stores all mutable state under the durable `/data` volume;
- exposes only the internal Relay port 8766;
- checks `GET /ready`, not only process liveness;
- handles `SIGTERM` through `commons relay serve`; and
- provides generation-manifest `backup` and `restore` maintenance commands.

The Relay and Console access tokens are distinct secrets. The Compose example
mounts them from separate private files and does not expose either value to the
Console container or image metadata.

Building this image does not authorize npm publication, image publication,
deployment to T54 infrastructure, or replacement of a Python Relay.
