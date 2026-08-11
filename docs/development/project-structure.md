# Project structure

This document is a maintainer's map of the Commons TypeScript repository. It
explains where code belongs, how the main modules depend on one another, and
how the code is decomposed. For the system behavior and trust model, also read
[Architecture](../architecture.md). For review ownership, see
[Module ownership](module-ownership.md).

## Repository shape

The root is a private npm workspace. Only `agent-commons` is a publishable
package; the applications, example, and repository tooling are private
workspaces.

```text
commons-ts/
├── packages/
│   └── agent-commons/        publishable CLI, daemon, Relay, and runtime package
├── apps/
│   ├── console/              private React operator Console
│   └── video/                private Remotion product video
├── examples/
│   └── multi-agent-demo/     deterministic coordination demonstration
├── tools/
│   └── repository/           private repository and release gates
├── deploy/
│   ├── console/              static Console container
│   ├── container/            Relay container and SQLite maintenance entrypoint
│   └── self-hosting/         Compose kit, preflight, assembly, and smoke tests
├── compatibility/            frozen-Python fixtures, ledgers, and reports
├── docs/                     product, operator, testing, ADR, and developer docs
├── scripts/                  root compatibility-gate orchestration
├── .github/                  CI and release workflows plus toolchain helpers
├── package.json              canonical workspace commands and dependency policy
├── package-lock.json         exact dependency graph for every workspace
├── tsconfig.base.json        shared TypeScript compiler policy
└── tsconfig.json             root TypeScript project references
```

Generated or machine-local directories are not source boundaries:

- `node_modules/` is the root workspace installation;
- workspace `dist/` and video `out/` directories are build products;
- `.cache/` contains generated performance and soak evidence; and
- `.commons/` is local Commons state and must not be committed.

Root governance files (`AGENTS.md`, `CONTRIBUTING.md`, `GOVERNANCE.md`,
`SECURITY.md`, and related files) define repository-wide policy. The root npm
scripts are the canonical developer interface; the complete command list is
in [Developer commands](commands.md).

## Workspace and distribution boundaries

| Path | Workspace | Shipped to npm | Runtime role |
| --- | --- | --- | --- |
| `packages/agent-commons` | `agent-commons` | Yes | Product CLI, daemon, Relay, local coordination, and optional runtime integrations |
| `apps/console` | `@agent-commons/console` | No | Prebuilt, sealed browser application copied into the Console container |
| `apps/video` | `@agent-commons/video` | No | Remotion media generation only |
| `examples/multi-agent-demo` | `@agent-commons/multi-agent-demo` | No | Isolated demonstration and compatibility matrix |
| `tools/repository` | `@agent-commons/repository-tools` | No | Development, evidence, and publication gates |

`packages/agent-commons/package.json` defines the exact npm boundary. The
tarball contains compiled `dist` JavaScript, declarations and JSON (excluding
`dist/testing`), the `protocol/` artifacts, `skill/`, and package legal and
README files. Source tests, repository tools, the Console, examples,
compatibility fixtures, and deployment assembly code are not package runtime
dependencies.

The package exposes three supported executable/library entrypoints:

- `commons` -> `dist/cli/commons.js`;
- `commonsd` -> `dist/cli/commonsd.js`; and
- the package root `agent-commons`, which exports the Console schemas,
  validators and types, `CONSOLE_CONTRACT_VERSION`,
  `consoleContractDocument()`, and `consoleOpenApiDocument()` from
  `src/index.ts`.

The `exports` map does not expose source subpaths. Importing internal paths such
as `agent-commons/dist/storage/...` is unsupported.
`protocol/console.openapi.json` and `protocol/console.schema.json` are packaged
non-module resources for consumers that need a language-neutral Console
contract. They are present in the tarball but are not importable Node package
subpaths because the `exports` map exposes only the package root.
`skill/SKILL.md` and `skill/cline-rule.md` are model-host integration assets,
not executable TypeScript modules.

## Runtime dependency direction

Dependencies should flow from orchestration toward small, stable contracts and
domain functions. Durable storage remains authoritative; SSE and the browser
are projections, not alternate state stores.

```text
commons / commonsd
        |
        +--> CLI and daemon composition
        |       +--> config + scope + identity
        |       +--> local coordinator --> local store --> SQLite
        |       +--> Relay client -------> HTTP/SSE
        |       +--> runtime adapters ---> gateways and durable hook state
        |
        +--> Relay server --> Relay store --> SQLite
                              |
                              +--> Console read models and Relay events

Console browser --> same-origin Console HTTP/SSE --> Relay server

contracts + core primitives are imported downward throughout the graph
```

The practical source-layer rules are:

1. `contracts/` and `core/` define data, validation, errors, IDs, canonical
   forms, and pure domain behavior. They should not depend on orchestration.
2. `config/`, `process/`, and storage schema/operation modules provide bounded
   operating-system and persistence capabilities.
3. `storage/` composes durable operation interfaces over SQLite.
4. `local/`, `client/`, `relay/`, `daemon/`, and `runtime-adapters/` compose
   domain capabilities into services.
5. `cli/` and executable files are composition roots. They parse inputs,
   construct services, choose local or remote mode, format results, and close
   resources.
6. `apps/` and `examples/` may consume the supported package surface, but must
   not become dependencies of production package code.
7. `tools/repository` and `deploy/` are development and distribution
   infrastructure. Product applications and examples must not import them.

`npm run check:architecture` builds the actual runtime import graph and rejects
cycles, unresolved internal imports, repository escapes, package production
dependencies on package testing code, and forbidden workspace directions.
Type-only imports do not create runtime edges.

## `packages/agent-commons`

### Package-level layout

| Directory | Responsibility |
| --- | --- |
| `src/contracts` | TypeBox schemas, derived types, and structured error families |
| `src/core` | Pure identifiers, identity normalization, resource and lease rules, audit hashing, cursors, redaction, shell quoting, and plan diffs |
| `src/config` | Private paths/files, identity and remote configuration, scope enrollment, event cursors, and Skill layout |
| `src/process` | Private SQLite opening, cross-process file-lock serialization, and process identity inspection |
| `src/storage` | SQLite schemas, migrations, local/Relay operation groups, subscriptions, runtime wake state, backup and maintenance locks |
| `src/board` | Rebuildable filesystem projection for local mode |
| `src/local` | Application service over the local store, identity profile, and Board |
| `src/client` | Relay HTTP transport, project binding, response validation, method groups, SSE, subscription, and reconciliation |
| `src/relay` | Fastify server, HTTP contracts, Console session boundary, and operational observability |
| `src/daemon` | `commonsd` control server, background process control, subscription supervision, and runtime-wake supervision |
| `src/runtime` | Host/runtime identity resolution |
| `src/runtime-adapters` | Codex, Claude Code, and Cline translations, hook ownership, lifecycle/preflight/side-effect services, and wake delivery |
| `src/diagnostics` | Read-only Doctor inspection and repair planning |
| `src/self-test` | Built-in end-to-end and runtime smoke command implementation |
| `src/cli` | argv compatibility, command dispatch, command handlers, output, and guarded process wrappers |
| `src/testing` | Package-internal acceptance runners; compiled for repository tests but excluded from npm |
| `test` | Vitest unit, integration, process, fuzz, durability, and compatibility tests |
| `scripts` | Package build/test contract generation and exact-tarball verification |
| `protocol` | Generated language-neutral Console contracts |
| `skill` | Shipped Commons Skill and Cline rule |

### Contracts and core

`contracts/` owns externally observable shapes. Relay messages, tasks, leases,
events, Console responses, and the structured error hierarchy belong here.
`contracts/console.ts` is the TypeBox source of truth; generated artifacts are
bound through `contracts/console-artifacts.ts` and checked against `protocol/`.

`core/` contains deterministic behavior that does not need storage or network
access. Put canonicalization and state-independent rules here, rather than
duplicating them in a CLI handler, client method, or SQL adapter. Notable
modules include `identity.ts`, `project.ts`, `resource.ts`, `lease.ts`,
`audit.ts`, and `inbox-cursor.ts`.

Classes are deliberately uncommon. The production package uses classes mainly
for semantic `Error` types (`CommonsError`, `PolicyDenied`, `RelayError`,
`RelayDenied`, `RemoteClientError`, `RemotePolicyDenied`, `IdentityError`, and
`CliUsageError`). `client/event-subscriber.ts` also has a private
`EventHandlerFailure` error used to preserve subscriber failure context.
Services and stores are typed interfaces returned by factory functions. This
makes dependencies explicit and lets tests inject clocks, ID factories,
transports, paths, and stores without inheritance or a global container.

### Configuration and scope

`config/paths.ts` maps a `CommonsEnvironment` to a typed `CommonsPaths` object.
`filesystem.ts` owns bounded reads and private atomic writes. Configuration
stores and services follow an interface/factory pair:

- `IdentityProfileStore` / `createIdentityProfileStore`;
- `RemoteConfigStore` / `createRemoteConfigStore`;
- `EventCursorStore` / `createEventCursorStore`; and
- `ScopeManager` / `createScopeManager`.

`scope.ts` resolves the canonical workspace and the enrolled `local`, `remote`,
or `disabled` mode. Scope rules, canonical path aliases, and precedence must be
tested together because they decide whether any coordination side effect is
allowed. Filesystem safety belongs in `config/filesystem.ts` or `process/`, not
inside individual commands.

### Storage and local coordination

Storage is split by aggregate rather than exposed as one monolithic database
class. `local-store.ts` opens and verifies the local SQLite database, then
composes operation interfaces from:

- `local-artifacts.ts`, `local-audit.ts`, `local-messages.ts`,
  `local-operations.ts`, `local-outbox.ts`, `local-plans.ts`,
  `local-resources.ts`, and `local-tasks.ts`;
- `local-schema.ts` and `migration-runner.ts` for schema ownership; and
- `sqlite-backup.ts`, `sqlite-maintenance-lock.ts`, and
  `process/private-sqlite.ts` for database lifecycle and safety.

`openLocalStore()` returns the composed `LocalStore` interface. Individual
operation files normally export their own `...Operations` interface and a
`create...Operations()` factory that receives a database plus the narrow
clock/ID/audit dependencies it needs.

`local/coordinator.ts` is the local application boundary.
`createLocalCoordinator()` combines `LocalStore`, `IdentityProfileStore`, and
the optional `FilesystemBoard`; it translates user operations into durable
mutations and then reconciles the Board projection. New local behavior should
enter through the coordinator unless it is strictly a storage primitive.

The Relay storage facade follows the same pattern. `relay-store.ts` owns
database opening, migrations, project identity, event/audit invariants, and
composition. Domain operation groups live in `relay-messages.ts`,
`relay-tasks.ts`, `relay-leases.ts`, and `relay-console.ts`.
`relay-schema.ts` owns the Relay schema, version, and migration markers;
`relay-presence.ts` provides the pure presence projection consumed by the
store facade.
`openRelayStore()` returns `RelayStore`; callers do not receive the raw
`better-sqlite3` handle. `remote-subscription-store.ts` is intentionally
separate from local Board state, and `runtime-wake-store.ts` owns durable wake
targets, claims, notifications, and session locks.

### Relay client

`client/relay-client.ts` is a small composition facade. It validates options
and combines independently testable pieces:

| Module | Role |
| --- | --- |
| `relay-client-types.ts` | Public client options, records, and the composed `RelayClient` interface |
| `relay-transport.ts` | Current remote lookup, authentication, request execution, limits, retry, and close |
| `relay-http.ts` | URL/header/cookie helpers, bounded JSON reads, and HTTP error conversion |
| `relay-response.ts` | Strict task and lease response parsing |
| `relay-project-binding.ts` | Alias/display-name to canonical Project binding and refresh |
| `relay-agent-methods.ts` | Agent registration, heartbeat, and status operations |
| `relay-message-methods.ts` | Message send, fetch, read, acknowledge, and inbox operations |
| `relay-task-methods.ts` | Task create, update, list, and get operations |
| `relay-lease-methods.ts` | Lease acquire, list, renew, and release operations |
| `relay-resource-methods.ts` | Resource and canonical ID operations |
| `relay-status-methods.ts` | Status and capability discovery |
| `relay-coordination-methods.ts` | Composition of the domain method groups |
| `relay-events.ts` | Event cursor validation, streaming, cancellation, and legacy fallback |
| `sse.ts` | SSE byte/text parsing |
| `event-subscriber.ts` | Durable subscribe, persist, cursor advancement, and reconciliation loop |
| `remote-reconciliation.ts` | Authoritative post-event snapshot rebuilding |

The normal pattern for adding a Relay client capability is: extend a typed
method interface, implement its domain method module using the narrow
`RelayMethodContext` (or `RelayCoordinationContext` when canonical Project
binding is required), compose it in `relay-client.ts`, and add transport and
failure-path tests. Do not add unrelated request logic back to the facade.

### Relay server

`relay/server.ts` is the Fastify composition boundary. It owns authentication,
request limits, project-context reconciliation, route registration, Console
HTTP/SSE, and server lifecycle. It delegates durable mutations and reads to a
`RelayStore` and reports timing/outcomes through
`relay/operational-observability.ts`.

`relay/contracts.ts` contains strict request schemas. Shared response schemas
belong in `contracts/`, while session-cookie encoding and verification belong
in `relay/console-session.ts`. Route handlers must not maintain authoritative
in-memory state. A successful mutation must be durable before an SSE event is
used as a notification.

### CLI and daemon

`cli/commons.ts` and `cli/commonsd.ts` are intentionally tiny executable
entrypoints. `cli/run.ts` is the CLI composition root: it creates paths,
identity, remote and scope stores; selects local or remote coordination; routes
commands; translates known errors; and closes acquired resources.

CLI parsing is separated from execution:

- `argv.ts`, `manifest.ts`, the command-manifest JSON files, and `help.ts` own
  Python-compatible argv/help behavior;
- `io.ts` and `output.ts` isolate human/JSON output from `process.stdout`;
- `*-command.ts` files own one command family; and
- `guarded-command.ts` plus `guarded-coordination.ts` wrap an exact child argv
  with lease acquisition, renewal, fencing verification, and process cleanup.

Add a CLI subcommand to the manifests, parsing/help layer, one focused command
module, and process-level compatibility tests. Avoid embedding service
construction in leaf handlers; injectable dependencies belong in `run.ts` or
the handler's dependency interface.

`daemon/` owns the private local control server and worker supervision.
`control.ts` manages the background process and operator commands;
`server.ts` composes the daemon; `subscription-supervisor.ts` and
`runtime-wake-supervisor.ts` own bounded worker lifecycles. Durable event,
cursor, and wake stores remain below the supervisors so a daemon restart does
not lose coordination state.

### Runtime adapters and recovery

Runtime integration is split into four concerns:

1. `protocol.ts` defines the host-neutral hook envelope and result schemas.
2. `codex-adapter.ts`, `claude-adapter.ts`, and `cline-adapter.ts` translate
   host-specific input and output without installing files.
3. `codex-hooks.ts`, `claude-hooks.ts`, and `cline-hooks.ts` inspect, merge,
   install, and uninstall runtime-owned configuration.
4. Services and gateways (`preflight.ts`, `lifecycle.ts`, `next-turn.ts`,
   `side-effect-guard.ts`, and the `*-gateway.ts` files) apply coordination
   policy over local or remote implementations.

`resource-mapping.ts` maps tool inputs to protected resource IDs.
`runtime-owned-file.ts`, `runtime-json-config.ts`, and `runtime-file-lock.ts`
protect shared host configuration. `state-store.ts` persists hook/session
ownership. `wake.ts`, `wake-runner.ts`, `wake-worker.ts`, and the wake protocol
files isolate wake capability selection from subprocess delivery.

Package recovery and lifecycle acceptance code is under `src/testing`, notably
the `runtime-recovery-package-*` and `runtime-recovery-process-*` modules. It is
development evidence and is explicitly removed from the npm tarball.

### Runtime identity, diagnostics, and built-in self-test

`runtime/identity.ts` resolves the canonical host/runtime identity used by the
CLI, registration, adapters, and audit attribution. Host detection belongs in
that module; adapters should consume the resolved identity rather than invent
their own runtime labels.

`diagnostics/doctor.ts` owns read-only inspection, report construction, and
repair planning. New Doctor checks should be explicit report fields with
focused success, failure, redaction, and no-mutation tests. Applying a repair
must remain an explicit operator action outside the ordinary inspection path.

`self-test/e2e.ts` and `self-test/runtime-smoke.ts` implement the shipped
built-in self-test behavior. They exercise isolated product workflows from the
installed package and are distinct from repository-only acceptance runners in
`src/testing`. Add a built-in scenario only when users can run it safely from
the published package; release-only evidence belongs in `src/testing` instead.

## Console application

`apps/console` is a private Vite/React application served by the Console
container. It uses types from the supported `agent-commons` package root and
calls same-origin authenticated Relay APIs; it does not open SQLite or import
Relay internals.

The UI is decomposed by responsibility:

- `main.tsx` mounts the application; `App.tsx` performs session-level
  composition;
- `api.ts` owns bounded fetch calls and `ApiError`; `types.ts` re-exports
  package contract types;
- `useWorkspaceData.ts`, `useProjectCollection.ts`, `useDayActivity.ts`,
  `useAgentDetails.ts`, and `useLiveConsoleRefresh.ts` own asynchronous state,
  request fencing, pagination, and refresh effects;
- `dashboard-navigation.ts` is the navigation state/controller factory;
- `DashboardPresentation.tsx` assembles the selected workspace/project view;
- `WorkspaceViews.tsx`, `ProjectViews.tsx`, `DirectoryView.tsx`,
  `ProjectNavigation.tsx`, `ActivityRails.tsx`, and `DetailDrawers.tsx` are
  feature presentations;
- `ConsoleCards.tsx`, `ConsoleControls.tsx`, and `ConsoleSessionViews.tsx` are
  reusable view primitives;
- `console-view-contracts.ts` contains view-only filter and pagination types,
  while `display-format.ts` contains pure labels and formatters; and
- `AgentVillage.tsx`, `villageLevel.ts`, `villageNavigation.ts`,
  `villageProjectOrder.ts`, and `villageSpriteGeometry.ts` own the Phaser
  village and its deterministic geometry/navigation rules.

React components are functions. `ApiError extends Error` represents bounded
Console API failures. The notable non-error production UI class is
`CommonsVillageScene extends Phaser.Scene`, required by Phaser's lifecycle;
do not use it as a precedent for application-wide mutable controller classes.
`DashboardNavigationController` and hook controller types are interfaces over
functions and React state. Outside shipped runtime code, the acceptance runner
uses `PartitionProxy` to inject network partitions, and the repository release
checker uses `ArchiveLimitError` for bounded archive inspection; neither is a
product service abstraction.

`styles.css` is an ordered import manifest. CSS under `src/styles/` is split by
visual domain (`foundations`, shell, workspace, project navigation,
collections, rails, drawers, authentication, responsive rules, and targeted
overrides). Import order is part of the cascade contract; add rules to the
cohesive module and change the manifest order only with visual regression
evidence.

Unit tests live beside pure view helpers and hooks in `src/*.test.ts`.
Playwright scenarios and the isolated fixture server live in `e2e/`.
Village asset generation is under `scripts/`; reusable geometry/image/atlas
steps are split into `scripts/village/`, while generated assets are written to
`public/` or ignored build/debug locations.

## Other workspaces and infrastructure

### Product video

`apps/video` is independent of the product runtime. `src/Root.tsx` registers
Remotion compositions; `CommonsIntroduction.tsx`, `scenes.tsx`,
`components.tsx`, and `theme.ts` split narrative, scene, reusable presentation,
and tokens. `media-manifest.json` plus `scripts/check-media.ts` bind media
inputs, and render verification stays in `scripts/`.

### Multi-Agent demo

`examples/multi-agent-demo` is a deterministic, recording-safe application.
`demo-cli.ts` is its command root, `demo-state.ts` owns isolated state,
`operation-command.ts` and `process-cleanup.ts` model guarded execution, and
`payment-api.ts`/`worker.ts` provide the example workload. `prompts/`,
`migrations/`, and `staging/` are scenario inputs. Unit tests and
`relay-matrix.test.ts` prove local, TypeScript Relay, and frozen-Python
interoperation without making the example production infrastructure.

### Repository and release tooling

`tools/repository` is a private TypeScript workspace. Its files are executable
checks or small libraries used by checks:

- `check-architecture.ts`, `check-maintainability.ts`, `check-docs.ts`,
  `check-entrypoints.ts`, and `check-public-tree.ts` enforce repository shape;
- `check-release.ts`, `check-release-candidate.ts`,
  `create-release-sbom.ts`, `release-publication-policy.ts`, and
  `verify-npm-provenance.ts` own exact artifact policy;
- `check-compatibility-report.ts`, `check-test-parity.ts`, and
  `install-python-oracle.ts` own the frozen-oracle boundary; and
- `create-adopter-evidence.ts` composes focused identity, privacy, SBOM, M7,
  operational, self-hosting, and platform validators from the
  `adopter-evidence-*` modules.

`repository.ts` centralizes Git/worktree/path/digest access. Checkers use
exported projection interfaces and pure validation functions where possible,
with a small CLI tail for exit status. Their tests live in
`tools/repository/test` and often construct isolated Git repositories or
artifact fixtures.

### Deployment

`deploy/container` builds and starts the private Relay and contains the SQLite
maintenance entrypoint. `deploy/console` builds/serves static Console assets.
`deploy/self-hosting` assembles those pieces around a retained, verified npm
candidate: `prepare-context.mjs` prepares the build context, `preflight.mjs`
checks operator inputs, `compose.yaml` declares services, and `smoke.sh` plus
`tls-smoke-proxy.mjs` prove the supported lifecycle and TLS boundary.

Deployment files consume a release artifact; they must not silently rebuild a
different package. Secrets and databases are mounted/configured at runtime and
must never be copied into the repository or evidence bundle.

### Compatibility and evidence

`compatibility/` contains sanitized, machine-readable observations, not
production runtime code:

- `oracle/` pins the frozen Python 0.4 archive and its boundary;
- `fixtures/` contains CLI, identity, Console, and SQLite fixtures;
- `migration-ledger.json`, `python-test-parity.json`, and source ledgers define
  coverage and accepted migration work; and
- `reports/` records versioned TypeScript compatibility decisions.

Root `scripts/run-m7-gate.mjs` and `scripts/m7-evidence.mjs` orchestrate the
compatibility gate. Python is invoked only as an explicit external oracle; it
is neither imported by production TypeScript nor required at runtime.

Documentation is organized by audience: `docs/adr/` records durable decisions,
`docs/deployment/` is for operators, `docs/releasing/` contains release-owner
supply-chain and publication controls, `docs/testing/` defines evidence
claims, `docs/development/` is for contributors, and `docs/research/` records
source and runtime investigations. Files directly under `docs/` cover product
behavior, adoption, onboarding, and operator workflows. `.github/workflows/`
maps those gates to CI and release jobs.

## Where to add a change

| Change | Primary location | Also update or prove |
| --- | --- | --- |
| New canonical ID, lease rule, or pure domain rule | `src/core` | focused unit tests and compatibility fixtures if observable |
| New public payload or response field | `src/contracts` | validators, generated `protocol/`, HTTP/client tests, compatibility report |
| New config or scope behavior | `src/config` | private-file/path tests, precedence tests, Doctor if operator-visible |
| New runtime identity rule | `src/runtime/identity.ts` | registration, adapter, audit, and compatibility tests |
| New Doctor check | `src/diagnostics/doctor.ts` | read-only/no-mutation, redaction, human/JSON, and repair-plan tests |
| New shipped self-test scenario | `src/self-test` | isolated install behavior, cleanup, and package lifecycle tests |
| New local operation | focused `src/storage/local-*.ts` module | `LocalStore`, `local/coordinator.ts`, Board/outbox reconciliation, tests |
| New Relay mutation/read | focused `src/storage/relay-*.ts` module | `RelayStore`, Relay route schema/handler, client method group, audit/SSE tests |
| New HTTP client capability | a `client/relay-*-methods.ts` module | method interface, facade composition, response and retry tests |
| New CLI command | `src/cli/*-command.ts` | manifests, parser/help, dispatcher, human/JSON and process compatibility tests |
| New runtime-host hook | relevant adapter and `*-hooks.ts` | host-neutral protocol, ownership/rollback, side-effect and lifecycle tests |
| New Console screen/data slice | `api.ts`, a focused hook, and a focused view | contract types, request fencing, accessibility, unit/E2E tests, scoped CSS |
| New repository policy | `tools/repository/src/check-*.ts` | adversarial fixture tests and developer documentation |
| New deployment behavior | `deploy/` | retained-candidate identity, preflight, smoke, recovery and operator docs |
| Accepted Python difference | implementation boundary | ADR, fixture/ledger/report update, differential evidence |

When a change crosses several rows, keep the durable contract and application
service changes distinct in the code even if they ship together. Review the
affected ownership areas listed in [Module ownership](module-ownership.md).

## Tests and proof boundaries

Tests are grouped by the boundary they prove rather than placed in one global
directory:

- `packages/agent-commons/test` tests product modules, real child processes,
  SQLite durability, runtime ownership, security, fuzzing, and Python parity;
- `apps/console/src/*.test.ts` tests pure Console behavior and hooks;
- `apps/console/e2e` tests the built browser application against a fixture or
  TypeScript Relay;
- `apps/console/scripts/*.test.ts` proves generated visual assets;
- `examples/multi-agent-demo/test` proves the example and mixed Relay matrix;
  and
- `tools/repository/test` proves the gates, containers, release candidates,
  evidence validation, and self-hosting artifacts.

Testing helpers that must execute from compiled package code live under
`packages/agent-commons/src/testing`, but production source is forbidden from
importing them and the npm file list excludes their output. Generated evidence
belongs in isolated temporary directories or documented ignored `.cache`
locations, never alongside source fixtures.

Use the smallest relevant command while developing, then the milestone gate
for a release-affecting change. See [Developer commands](commands.md) and
[Testing](testing.md).

## Maintenance rules and known debt

Prefer cohesive modules and explicit interfaces over large controller classes.
The common service pattern is:

```text
input/options interfaces
        |
        v
createThing(...) or openThing(...)
        |
        v
returned Thing interface with narrow methods and close/lifecycle ownership
```

Keep schemas beside the boundary that validates them, keep pure transformations
out of I/O modules, inject nondeterminism used by tests, and make resource
ownership (`close`, cancellation, locks, transactions) explicit. Barrels
(`index.ts`) should expose a coherent module surface; they should not hide
cycles or become dumping grounds. Comments should explain invariants and
non-obvious safety decisions, not restate code.

`npm run check:maintainability` enforces new production files at no more than
600 physical lines, test files at no more than 800, production functions at no
more than 200, test functions at no more than 400, and measured complexity at
no more than 25. `tools/repository/maintainability-baseline.json` is an exact
ratchet for reviewed legacy debt: an exception may not grow, move between
functions, or disappear without an explicit baseline update.

At the time this document was written, the baseline contains 80 files and 95
functions with reviewed exceptions. The largest production hotspots include:

- `src/storage/runtime-wake-store.ts`;
- `src/diagnostics/doctor.ts`;
- `src/storage/relay-store.ts` and `src/storage/relay-console.ts`;
- `src/runtime-adapters/state-store.ts`;
- `src/relay/server.ts`;
- `apps/console/src/AgentVillage.tsx`;
- `deploy/self-hosting/prepare-context.mjs`; and
- `packages/agent-commons/scripts/verify-skill-tarball.mjs`.

These are not invitations to perform mechanical line-count splits. Storage
transactions, event ordering, fencing, backup recovery, and runtime-owned file
updates must remain auditable and failure-atomic. Reduce a hotspot only when a
cohesive responsibility can be extracted with equivalent success, failure,
rollback, and concurrency tests. New work should not add debt merely because a
nearby file is already baselined.
