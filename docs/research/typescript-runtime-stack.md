# TypeScript Runtime Stack Research

**Research date:** 2026-08-04  
**Scope:** production runtime, storage, HTTP, contracts, workspace, testing,
asset tooling, and package release for the Commons TypeScript rewrite  
**Decision status:** recommendations for Milestone 1 ADRs; no dependency has
been installed and no package name has been reserved or published

## Executive recommendation

Use this initial stack for compatibility spikes:

- Node.js 24 LTS, ESM, and strict TypeScript;
- npm workspaces with one committed `package-lock.json`;
- TypeScript project references and unbundled server/CLI output;
- Fastify 5 for Relay HTTP lifecycle and schema-driven responses;
- JSON Schema as the protocol artifact, with TypeBox/Ajv as the leading schema
  candidate after a version-compatibility spike;
- `better-sqlite3` behind a narrow storage adapter for the first transaction
  spike;
- Vitest for unit/integration/differential tests and Playwright for Console E2E;
- `sharp` for deterministic image and sprite tooling;
- npm trusted publishing through GitHub Actions after the repository and package
  are approved for publication.

Do not select a library only because it is already familiar or built into the
runtime. Commons has unusually strict compatibility needs around SQLite
transactions, CLI process behavior, durable streams, and existing state. Every
choice above remains conditional on the corresponding Milestone 1 evidence.

## 1. Node.js baseline

### Finding

The official Node.js release page lists Node 24 as LTS and Node 26 as Current on
the research date. Node recommends Active or Maintenance LTS for production
applications.

Source: [Node.js releases](https://nodejs.org/en/about/previous-releases)

### Recommendation

- Target Node 24 LTS for the first TypeScript release.
- Set the exact minimum in `engines.node`, CI, Docker, diagnostics, and release
  workflows.
- Test the latest Node 24 patch in release CI. Add Node 26 only as a
  non-blocking forward-compatibility job until it reaches LTS and dependencies
  support it.
- Use ESM throughout new packages. Keep CommonJS only for a proven runtime or
  hook interoperability requirement.
- Publish a support policy tied to Node's LTS dates instead of accepting every
  installed Node version.

### Why not Node 26 yet

It is a Current release, not the conservative production baseline. Using it as
the floor would also increase native-addon and user-install risk without
providing a Commons-specific capability required by the rewrite.

## 2. Workspace and package manager

### Finding

npm workspaces manage multiple local packages from one top-level workspace and
link them during installation. `npm ci` respects workspaces and requires the
manifest and lockfile to agree. npm's documentation recommends committing the
lockfile for a reproducible dependency tree.

Sources:

- [npm workspaces](https://docs.npmjs.com/cli/v8/using-npm/workspaces/)
- [`npm ci`](https://docs.npmjs.com/cli/v11/commands/npm-ci/)
- [npm install and lockfiles](https://docs.npmjs.com/cli/install/)

### Recommendation

- Use npm workspaces because the final user-facing package is distributed by
  npm and the repository does not currently require a more complex package
  manager.
- Commit one root `package-lock.json` and require `npm ci` in CI and release
  jobs.
- Start without Turborepo, Nx, or another orchestration layer. Add one only
  after measured workspace build time or dependency ordering creates a real
  problem.
- Use TypeScript project references and explicit package exports to enforce
  module direction.
- Avoid bundling the Relay and CLI initially. Plain ESM output keeps native
  SQLite, dynamic package assets, stack traces, and process behavior easier to
  inspect. Vite and Remotion keep their existing app-specific bundlers.

## 3. SQLite driver

### Findings

Node 24 documents `node:sqlite` at stability `1.2`, Release Candidate. It
provides synchronous database access and backup APIs, but its stability label
is not yet appropriate as the only persistence dependency for a compatibility
rewrite with production data.

`better-sqlite3` exposes full transaction support and says prebuilt binaries
are available for LTS Node versions. It matches the synchronous transaction
shape needed for `BEGIN IMMEDIATE`, but it is a native addon and therefore must
be tested on every claimed operating system, architecture, container base, and
Node version.

Sources:

- [Node 24 `node:sqlite`](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html)
- [`better-sqlite3` project documentation](https://github.com/WiseLibs/better-sqlite3)

### Recommendation

Use `better-sqlite3` for the first Milestone 1 spike behind a deliberately
small internal interface. Select it for implementation only after all of these
tests pass:

1. Open copies of every Python-created local and Relay database.
2. Enable and verify WAL, foreign keys, and busy timeout.
3. Execute explicit `BEGIN IMMEDIATE` transactions.
4. Demonstrate one winner under concurrent conflicting lease acquisition.
5. Demonstrate atomic renew/release and stale fencing rejection.
6. Initialize/migrate concurrently from multiple processes.
7. Back up, integrity-check, restore, and reopen the database.
8. Install the exact package tarball on supported macOS and Linux targets and
   in the selected container base without an undeclared compiler dependency.
9. Close handles cleanly during signals and graceful Relay shutdown.
10. Meet large-project query and event-stream latency budgets.

The Relay spike must also measure event-loop lag. The local CLI can safely use a
synchronous driver for short operations, but the server must move coordination
and storage into a dedicated worker thread if production-shaped queries or
transactions violate request, health-check, or stream budgets. That worker must
own complete transaction-scoped use cases; splitting one lease operation across
multiple RPC calls would destroy atomicity.

Retain a storage adapter so `node:sqlite` can be reconsidered after it becomes
stable and passes the same matrix. The adapter must model Commons transactions,
not expose a generic SQL abstraction or ORM.

### Why not an ORM

Commons already has deployed schemas, idempotent repair paths, explicit SQL
ordering, SQLite pragmas, and transaction-level fencing requirements. An ORM
would not remove the difficult work and could hide the exact SQL and migration
behavior the rewrite must preserve.

## 4. Relay HTTP framework

### Findings

Fastify 5 has a documented request lifecycle, TypeScript support, JSON Schema
validation, and response serialization. Its response schemas can reduce
accidental data disclosure by serializing only declared fields. Fastify warns
that schemas are compiled with generated functions, so schemas must be treated
as trusted application code, not accepted from users. It also recommends doing
database work in hooks/handlers rather than asynchronous initial validation.

Sources:

- [Fastify 5 reference](https://fastify.dev/docs/latest/Reference/)
- [Fastify validation and serialization](https://fastify.dev/docs/v5.7.x/Reference/Validation-and-Serialization/)
- [Fastify TypeScript reference](https://fastify.dev/docs/v5.7.x/Reference/TypeScript/)

### Recommendation

Use Fastify 5 for the Relay spike. The framework is accepted only after a
golden protocol fixture proves:

- exact HTTP statuses, headers, body-size rejection, and error envelopes;
- token and signed-cookie behavior;
- loopback proxy behavior and reverse-proxy configuration;
- SSE headers, event IDs, replay, keepalive, disconnect, and bounded stream
  lifetime;
- cancellation propagation through request abort signals;
- graceful stop while requests and streams are active;
- response schemas do not drop compatibility fields or expose internal fields;
- validation failures map to Commons error codes and remediation consistently.

Keep handlers thin. Fastify owns transport lifecycle; the `core` deep module
owns coordination decisions and the `storage` deep module owns transactions.

## 5. Runtime schemas and protocol artifacts

### Findings

Fastify is JSON Schema-oriented and uses Ajv for validation. TypeBox creates
JSON Schema values while inferring TypeScript types. The current TypeBox
project has separate generations: its 0.x line is the maintained compatibility
line for TypeScript 5/6, while 1.x is ESM-only and targets newer TypeScript
compiler generations.

Source: [TypeBox project documentation](https://github.com/sinclairzx81/typebox)

### Recommendation

Prefer a JSON Schema-first contract package because Commons needs:

- runtime validation for untrusted HTTP, CLI, config, and hook input;
- generated OpenAPI/JSON Schema artifacts for mixed implementations;
- static TypeScript types;
- response allowlists;
- versioned fixture validation independent of the server framework.

TypeBox plus Ajv is the leading candidate, but Milestone 1 must select and pin a
TypeBox/TypeScript combination after testing recursive schemas, discriminated
unions, defaults, `additionalProperties`, nullable compatibility fields, error
formatting, and generated JSON Schema stability. Do not use TypeBox-only
extended types in public wire schemas.

Zod remains the fallback if developer ergonomics or non-HTTP validation is
materially better, but it would need a reviewed JSON Schema generation path.
Two independent schema systems are not acceptable.

## 6. CLI parsing and process control

### Recommendation

Prototype a maintained command library behind a Commons argv adapter rather
than exposing library objects to application code. The adapter must:

- remove and record `--json` from every currently valid position before `--`;
- preserve every byte after `--` for guarded child processes;
- distinguish parse errors, Commons errors, policy denial, and child exits;
- route human output, JSON, stdout, and stderr explicitly;
- forward signals and use the child's exact exit status;
- release or retain leases according to the documented wrapper outcome;
- generate a machine-readable command manifest and golden help text.

Do not select Commander, Clipanion, `util.parseArgs`, or another parser until
the frozen Python argv corpus passes. The parser is replaceable; the Commons
process contract is not.

Use Node child-process APIs with `shell: false` by default. Runtime hooks and
wrappers must pass argument arrays, not concatenate untrusted shell strings.

## 7. Durable subscription and transport

### Recommendation

Keep SSE as the first compatibility transport because it already exists in the
Relay/Console contract. Implement one durable subscription interface with:

- Relay event ID and persisted cursor;
- idempotent local application;
- reconnect backoff with jitter and an upper bound;
- duplicate suppression;
- full inbox/task/lease reconciliation after reconnect;
- explicit heartbeat and stale connection detection;
- supervisor restart and machine sleep/wake handling;
- runtime-specific notification after durable receipt.

WebSocket can be added later behind the same interface if a measured latency or
bidirectional-control need justifies it. WebSocket does not replace persistence,
the cursor, supervisor, reconciliation, or a host runtime wake/resume adapter.

## 8. Tests and browser surface

### Recommendation

- Use Vitest for pure, SQLite, filesystem, process, HTTP, fixture, differential,
  and package tests. Run concurrency assertions in separate OS processes, not
  only worker threads.
- Keep Playwright for Console E2E, desktop/mobile screenshots, stale-request
  switching, project isolation, canvas pixel checks, and accessibility.
- Keep Phaser and React versions initially. A language rewrite is not a reason
  to mix in a Console redesign or game-engine migration.
- Build a TypeScript fixture Relay through the private repository testkit and
  packaged Relay; do not mock the protocol for Console release gates.
- Run the frozen Python CLI/Relay as subprocesses or containers during the
  compatibility window. Do not import Python modules into the target code.

## 9. Image and sprite tooling

### Finding

`sharp` publishes prebuilt binaries for supported platform/architecture
combinations and selects the relevant binary during installation.

Source: [`sharp` installation documentation](https://sharp.pixelplumbing.com/install/)

### Recommendation

Use `sharp` for decoding, compositing, cropping, alpha, chroma removal, and
encoding. Keep collision polygons, atlas metadata, frame geometry, and z-order
logic in pure TypeScript modules so they can be property-tested without image
I/O.

The Pillow-to-`sharp` port must compare dimensions, frame coordinates, alpha
masks, hashes where deterministic, and approved rendered images. A visually
similar output is insufficient if collision or sprite metadata changes.

## 10. Logging and operations

### Recommendation

Use a structured logger compatible with Fastify's logging surface and configure
Commons-owned redaction for authorization headers, cookies, tokens, message
bodies, artifact contents, private paths, hook payloads, and environment data.

Required operational signals:

- version, protocol version, schema migration version, and process role;
- request ID, endpoint family, status, and bounded latency;
- database busy/transaction duration and migration outcome;
- active streams, cursor lag, reconnect attempts, and reconciliation outcome;
- Agent heartbeat counts and lease conflicts as bounded metrics;
- health, readiness, graceful shutdown, and backup status.

Do not log raw SQL parameters, message text, tokens, cookies, or full local
paths. Metrics labels must not use Agent IDs, handles, messages, or resources
with unbounded cardinality.

## 11. npm package and trusted publishing

### Findings

npm trusted publishing uses OIDC instead of a long-lived write token. The
current npm documentation requires npm CLI 11.5.1 or newer and Node 22.14 or
newer. GitHub publishing must run on a GitHub-hosted runner with `id-token:
write`. Trusted publishing automatically generates provenance for a public
package from a public repository; private repositories do not receive that
provenance even when the package is public.

Sources:

- [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
- [npm package provenance](https://docs.npmjs.com/generating-provenance-statements/)

### Recommendation

- Publish one user-facing package with `commons` and `commonsd` binaries.
- Build one tarball, inspect it, install it in clean environments, and publish
  that exact content.
- Configure trusted publishing only after repository/package ownership and
  workflow names are final and explicitly approved.
- Use a GitHub-hosted release runner, protected environment, minimal
  permissions, protected tags, checksums, SBOM, and GitHub Release.
- Remove long-lived npm write tokens after trusted publishing is proven.
- Keep the source repository public if provenance is a release requirement.
- Test package contents for secrets, databases, logs, internal hosts, source
  maps, test fixtures, local paths, and unintended workspace packages.

Package-name availability is time-sensitive and must be rechecked immediately
before reservation. Research or a local `npm view` result is not authorization
to reserve or publish a name.

## 12. Rejected shortcuts

- **Direct line-by-line translation:** misses process, transaction, migration,
  and mixed-version contracts.
- **Node built-in SQLite without a spike:** current Node 24 stability remains
  Release Candidate and does not prove deployed-schema compatibility.
- **ORM-first storage:** obscures the explicit SQL and transaction behavior
  needed for fencing and migrations.
- **WebSocket-first real-time rewrite:** changes transport before durable cursor
  and recovery behavior is proven.
- **Skill-only runtime support:** a Skill is selected by a model and cannot
  guarantee startup, pre-tool enforcement, or wake a terminated session.
- **Bundling every Node package into one executable:** complicates native
  SQLite, package assets, diagnostics, licenses, and stack traces before a need
  is demonstrated.
- **Publishing early to test installation:** exact local tarballs and clean
  homes provide the evidence without creating an irreversible public artifact.

## 13. Decision gates

Milestone 1 closes only after these ADRs include measured results:

1. Node 24 LTS and ESM support matrix.
2. npm workspace and unbundled output layout.
3. SQLite driver transaction, migration, backup, prebuild, and performance
   matrix.
4. Fastify protocol, SSE, cookie, timeout, and graceful lifecycle fixture.
5. Runtime schema version and stable generated artifacts.
6. CLI parser/process golden corpus.
7. Durable subscription and optional WebSocket boundary.
8. Runtime adapter trust/configuration model.
9. npm trusted-publishing and exact-artifact release design.

## Conclusion

The recommended stack is deliberately conventional, but the validation is not
lightweight. Node 24, npm workspaces, Fastify, `better-sqlite3`, JSON Schema,
Vitest, Playwright, and `sharp` can implement the product experience. The
rewrite becomes reliable only when those tools are hidden behind Commons-owned
contracts and pass the Python compatibility, SQLite concurrency, runtime
recovery, package, and rollback matrices in the roadmap.
