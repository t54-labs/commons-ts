# Commons TypeScript Independent Implementation Roadmap

**Status:** Implementation and local acceptance complete; external release approval pending
**Planning date:** 2026-08-04  
**Source product:** `t54-labs/commons` / `agent-commons`  
**Source code baseline:** `88fafd0063ecfb66eb8230ffeafa5cbefa2df353`  
**Planning worktree:** `2a5e0b6f2427fce81b9e3d65998424bfe4fe6945`
(the additional commit contains research documentation, not product changes)  
**Target repository:** `commons-ts`  
**Target package:** `agent-commons` on npm, subject to name and publishing approval  
**Current Python release line:** `0.4.x`

### Current execution state (2026-08-10)

| Milestone | Current status |
| --- | --- |
| M0-M7 | Complete: frozen contracts, local and remote coordination, CLI, daemon, Skills, durable SSE, Relay operations, four-way compatibility, and exact-package lifecycle gates pass |
| M8 | Complete for every published capability claim: the canonical hook protocol, crash-safe state, shared preflight, fenced pre-side-effect guard, lifecycle cleanup, native adapters, durable automatic wake, count-only next-turn delivery, macOS/Linux cross-runtime recovery, and the capability matrix pass; provider-authenticated or native-trust rows not claimed by the product remain explicitly open supplemental evidence under ADR 0043 |
| M9 | Complete: Console, TypeScript Relay fixture, browser E2E, deterministic asset pipelines, collision geometry, visual goldens, the Remotion app, multi-Agent demo, repository/release checks, canonical npm commands, and the isolated frozen-oracle boundary pass |
| M10 | Complete: adversarial hardening, concurrency, migration, durability, security, performance, soak, and compatibility evidence pass locally |
| M11 | M11.1-M11.8 complete locally: production-byte npm packaging, provenance policy, SBOM, standalone self-hosting kit, documentation, and exact-artifact release-candidate gates pass; M11.9 remains an explicit external-action approval |
| M12 | M12.1-M12.8 complete locally: macOS, Linux `arm64`/`amd64`, process-isolated collaboration, zero-network scopes, TLS/crash recovery, TypeScript upgrade/rollback, and sanitized evidence gates pass; M12.9-M12.10 remain approval and GA publication gates |

## 1. Executive decision

Commons should be rewritten as a TypeScript product, not translated file by
file. The rewrite must preserve the observable behavior of the current Python
implementation while replacing every Python-owned surface:

- the local coordination engine and filesystem Board;
- both SQLite schemas and their migration behavior;
- the Relay HTTP API, Console query API, and SSE event stream;
- the CLI, daemon, wrappers, installer, Skill packaging, and diagnostics;
- tests, fixtures, examples, asset generation, release checks, and operational
  scripts;
- integration behavior for Codex, Claude Code, and Cline.

The React/Phaser Console and Remotion video already use TypeScript. They should
be moved into the new workspace and integrated with the rewritten Relay, not
rewritten for its own sake.

The implementation is complete only when the TypeScript product passes the
mixed-version compatibility matrix, can open existing Commons state safely,
ships reproducible npm and container artifacts, passes a clean-room adopter
deployment, and contains no Python-owned production surface. It is an
independent implementation for TypeScript-native teams, not a migration of the
T54 production Relay.

## 2. Goals and non-goals

### 2.1 Goals

1. Deliver one installable TypeScript distribution for the Commons CLI and
   Relay on supported Node.js LTS versions.
2. Preserve existing commands, JSON output, error semantics, state, message
   delivery, lease fencing, audit integrity, and Console behavior.
3. Keep Python and TypeScript clients and Relays interoperable in every
   supported combination without imposing a retirement timeline on either
   implementation.
4. Preserve the filesystem-first local mode and the private, self-hosted team
   Relay model. MCP remains optional and is not introduced as a dependency.
5. Make restart, reconnect, sleep/wake, and missed-event recovery explicit
   product guarantees instead of assuming that a live transport is durable.
6. Keep the project attractive to outside contributors through a coherent
   monorepo, typed public contracts, reproducible builds, and documented module
   ownership.
7. Let teams choose the Python or TypeScript implementation independently;
   neither distribution requires the other at runtime.

### 2.2 Non-goals

1. This rewrite does not redesign Commons as a public multi-tenant SaaS.
2. It does not expose the private T54 Relay or its data to the public.
3. It does not introduce MCP as a required transport or runtime dependency.
4. It does not make WebSocket, SSE, or any other live connection the source of
   truth. The durable inbox, cursor, and SQLite state remain authoritative.
5. It does not change resource ownership, fencing, privacy, scope enrollment,
   or Agent identity semantics merely to simplify implementation.
6. It does not promise Windows or hosted-agent support until the corresponding
   end-to-end matrix passes.
7. It does not replace, migrate, or retire the T54 Python production Relay or
   PyPI distribution.
8. It does not publish an npm package, change repository visibility, or deploy
   an external Relay without explicit release-owner approval.

### 2.3 Implementation Goal boundary

The implementation Goal is complete when Milestones 0-12 pass on the exact npm
tarball and container artifacts and a clean-room environment proves that a new
team can install, self-host, operate, upgrade, and recover the TypeScript
product without a Python runtime or source checkout. This is a complete,
deployment-ready product, not an MVP.

The Goal does not implicitly authorize irreversible external operations. Public
npm publication, public repository visibility changes, or deployment to an
externally reachable Relay remain separately approved release actions. The T54
Python production service, its PyPI release line, and its operating data are
outside this repository's rollout plan.

### 2.4 Terminology boundary

In this Roadmap, **implementation replacement** means reimplementing behavior
inside `commons-ts`, and **schema migration** means upgrading state owned by a
team that chose the TypeScript product. **Compatible-state import** means an
optional adopter-controlled copy of supported Commons state into that team's
own TypeScript deployment. None of these terms means migrating T54 production,
cutting over `commons.t54.ai`, or deprecating the Python/PyPI product line.

### 2.5 Parallel product lines

| Product line | Intended operator | Distribution | Runtime role | This Roadmap may change it |
| --- | --- | --- | --- | --- |
| Commons Python | T54 and existing Python adopters | PyPI and the existing Python deployment process | Authoritative T54 production implementation | No |
| Commons TypeScript | TypeScript-native teams and open-source adopters | npm package and self-hosted containers | Independent, complete Commons implementation | Yes |
| Frozen Python 0.4 oracle | `commons-ts` maintainers | Digest-pinned test fixture | Black-box compatibility evidence only | Only through a compatibility ADR |

The two product implementations can coexist indefinitely. A TypeScript release
does not trigger a Python deployment, a PyPI release, a T54 maintenance window,
or a change to `commons.t54.ai`. Conversely, Python production changes do not
block an independently verified TypeScript release unless they deliberately
change a compatibility contract claimed by this repository.

## 3. Requirements

Every requirement is release-blocking unless marked `SHOULD`.

### 3.1 Product and behavior requirements

- **REQ-P01 - Scope-first enrollment:** `remote`, `local`, `disabled`, and
  unresolved workspace behavior must remain explicit. Unknown scope must never
  auto-enroll or leak work context.
- **REQ-P02 - Human attribution:** new Agents must keep the configured human
  owner prefix, unique handle, contact code, runtime, workspace, and project
  attribution rules. Legacy unattributed Agents retain their documented
  compatibility treatment.
- **REQ-P03 - Local coordination:** local Agent registration, tasks, plans,
  messages, context, leases, resources, artifacts, audit, export, and wrappers
  must preserve existing behavior.
- **REQ-P04 - Remote coordination:** Relay registration, heartbeat, direct
  messages, broadcasts, receipts, task ownership, dependencies, leases,
  resource normalization, audit, and Console queries must preserve behavior.
- **REQ-P05 - Lease safety:** exclusive conflict detection, canonical resource
  IDs, TTL, atomic renewal, release authorization, and monotonically advancing
  `fencing_epoch` must remain correct under concurrency and stale clients.
- **REQ-P06 - Durable messages:** inbox pagination, archive retrieval by ID,
  receipts, audience capture, completeness metadata, and redaction must not
  regress.
- **REQ-P07 - Durable real-time:** event delivery must combine a durable outbox
  and cursor, a reconnecting supervisor, periodic reconciliation, and an
  independently tested runtime wake/resume adapter. Live transport alone is
  insufficient.
- **REQ-P08 - Explicit work state:** Console activity must use heartbeat and
  explicit task/status evidence, not infer work from arbitrary message volume.
- **REQ-P09 - Read-only Console:** the shipped Console remains a read-only
  operational view unless a separate, reviewed product change adds mutations.
- **REQ-P10 - Filesystem mode:** local-only work remains possible without a
  Relay, MCP server, or background cloud service.

### 3.2 CLI compatibility requirements

- **REQ-C01 - Command parity:** every current command group, subcommand, alias,
  option, default, and wrapper must have an explicit parity disposition.
- **REQ-C02 - JSON parity:** `--json` must work in every currently supported
  argv position before `--`; field names, nullability, types, and nesting are a
  versioned contract.
- **REQ-C03 - Process parity:** stdout, stderr, human output, exit codes, signal
  forwarding, wrapped-command exit propagation, and cleanup behavior must be
  tested.
- **REQ-C04 - Config parity:** existing files under `~/.commons`, workspace
  scope files, remote definitions, token-file permissions, and environment
  variables must continue to work.
- **REQ-C05 - Stable executable:** installation must expose `commons` and
  `commonsd` without requiring a source checkout. PATH shadowing by an old
  `pipx` executable must be detected and explained.
- **REQ-C06 - Runtime-neutral Skill:** one canonical Skill must describe the
  workflow for Codex, Claude Code, and Cline without runtime-specific false
  claims.

### 3.3 Protocol compatibility requirements

- **REQ-H01 - HTTP parity:** methods, paths, status codes, request/response
  bodies, auth behavior, body limits, timeouts, pagination, and cache headers
  are versioned contracts.
- **REQ-H02 - Error parity:** `error`, `error_code`, `error_source`, details,
  remediation, and policy-denial status semantics must remain stable.
- **REQ-H03 - Mixed versions:** Python CLI to TypeScript Relay, TypeScript CLI
  to Python Relay, and both same-language combinations must pass.
- **REQ-H04 - Console session security:** bearer-token exchange, signed
  `HttpOnly` cookie behavior, expiry, logout, and reverse-proxy behavior must be
  preserved.
- **REQ-H05 - Stream parity:** SSE event IDs, replay, `Last-Event-ID`, keepalive,
  bounded connection duration, disconnect handling, and reconciliation must be
  proven. A future WebSocket transport must implement the same cursor contract.
- **REQ-H06 - Version negotiation:** clients and Relays must expose protocol
  and capability versions so unsupported combinations fail with remediation.

### 3.4 Data and migration requirements

- **REQ-D01 - Existing DB support:** TypeScript must open and operate on
  Python-created local and Relay SQLite databases without data loss.
- **REQ-D02 - Rollback support:** a TypeScript deployment must restore a
  verified backup or roll back to its previous compatible TypeScript release.
  Python reopen compatibility remains a mixed-version conformance check, not a
  T54 production migration requirement.
- **REQ-D03 - Transaction parity:** WAL, foreign keys, busy timeout, transaction
  boundaries, `BEGIN IMMEDIATE` lease acquisition, and concurrent initialization
  behavior must remain explicit.
- **REQ-D04 - Numbered migrations:** replace ad hoc schema checks with an
  ordered, idempotent migration ledger that recognizes every deployed schema
  shape.
- **REQ-D05 - Audit integrity:** audit-chain hashes, ordering, canonical
  serialization, actor attribution, and verification output must remain stable.
- **REQ-D06 - Filesystem effects:** directory layout, atomic writes,
  permissions, redaction, artifacts, exports, and Board sync behavior must be
  compatible.
- **REQ-D07 - Backup and recovery:** every mutating migration and self-hosted
  deployment upgrade must include backup, restore, corruption detection, and
  recovery rehearsal.

### 3.5 Security and privacy requirements

- **REQ-S01 - Trusted-team boundary:** the shared Relay token remains a private
  team admission boundary, not a public authentication system.
- **REQ-S02 - No implicit disclosure:** Agent plans, locks, messages, paths, and
  project membership are visible only inside the enrolled local scope or
  private Relay project.
- **REQ-S03 - Secret handling:** token files require private permissions;
  secrets, cookies, DBs, local identities, and internal deployment values never
  enter Git or package artifacts.
- **REQ-S04 - Untrusted content:** messages, artifacts, paths, handles, and hook
  payloads are validated and rendered or logged without command, terminal,
  Markdown, HTML, or SQL injection.
- **REQ-S05 - Fail-closed side effects:** wrappers and runtime pre-tool guards
  must prevent protected operations when policy or lease checks deny them.
- **REQ-S06 - Supply chain:** lockfiles, provenance, dependency review, SBOM,
  license policy, reproducible package contents, and release checks are
  required before publication.
- **REQ-S07 - History hygiene:** the new repository starts with clean history;
  source `.git`, local runtime state, and sensitive historical files are not
  copied.

### 3.6 Runtime integration requirements

- **REQ-R01 - Codex:** support canonical Skill locations, diagnostics, explicit
  runtime identity, and opt-in deterministic lifecycle hooks where available.
- **REQ-R02 - Claude Code:** preserve Skill support and add opt-in lifecycle
  integration without overwriting unrelated user hooks or settings.
- **REQ-R03 - Cline:** add first-class Skill, rule, diagnostics, runtime
  identity, and a validated plugin or hook adapter; do not treat Cline as a
  Claude alias.
- **REQ-R04 - Lifecycle:** startup, resume, first risky tool, completion,
  cancellation, crash, compaction where applicable, and shutdown must have
  defined coordination behavior.
- **REQ-R05 - Wake semantics:** distinguish transport receipt, durable queueing,
  context injection, session resume, and new run creation. Product claims must
  identify which level each runtime supports.

### 3.7 Distribution and operations requirements

- **REQ-O01 - Node baseline:** support a documented active Node.js LTS line and
  enforce it in package metadata, CI, Docker, and diagnostics.
- **REQ-O02 - Package manager:** use one committed workspace lockfile and
  deterministic clean installs.
- **REQ-O03 - npm release:** build once, test the exact tarball, publish that
  artifact through trusted publishing with provenance, and attach checksums to
  the matching GitHub Release.
- **REQ-O04 - Container parity:** ship a non-root Relay container with a health
  check, persistent `/data`, graceful shutdown, and documented backup behavior.
- **REQ-O05 - Observability:** structured logs, request IDs, health/readiness,
  migration state, stream subscriber counts, reconnect metrics, and bounded
  cardinality must be available without exposing message bodies or tokens.
- **REQ-O06 - Adoption and upgrade path:** document clean install, optional
  compatible-state import from a Python deployment, TypeScript-to-TypeScript
  upgrade and rollback, duplicate executable detection, Skill refresh, and
  runtime restart. State import is an adopter capability, not a T54 production
  migration plan.
- **REQ-O07 - Offline operation:** local mode and installation diagnostics must
  produce useful errors when the Relay is unavailable.

### 3.8 Quality and repository requirements

- **REQ-Q01 - Strict TypeScript:** production packages use strict type checking,
  explicit public types, no unchecked `any`, and validated external input.
- **REQ-Q02 - Deep modules:** protocol, coordination, persistence, transport,
  CLI, and runtime adapters expose small stable interfaces and hide internal
  complexity.
- **REQ-Q03 - One task per commit:** each completed roadmap subtask is committed
  separately with its tests and documentation.
- **REQ-Q04 - Zero Python:** the final tree has no `.py`, `.pyi`, Python
  shebang, Python build metadata, or Python command in tests, examples, Docker,
  CI, release workflows, docs, or generated assets.
- **REQ-Q05 - Open-source readiness:** README, architecture, protocol, security,
  contribution, code of conduct, support, release, and governance documents
  describe the TypeScript product accurately.

## 4. Current Python inventory and target ownership

This inventory is a required behavior-coverage checklist. A Python source
surface is considered reimplemented only after its observable behavior is
owned and tested in the target TypeScript module.

| Current Python surface | Responsibility | Planned TypeScript owner |
| --- | --- | --- |
| `commons/board.py` | Local filesystem Board | `packages/agent-commons/src/storage` and `core` |
| `commons/cli.py` | Command parsing and dispatch | `packages/agent-commons/src/cli` |
| `commons/daemon.py` | Background watch/reconcile loop | `packages/agent-commons/src/cli` runtime supervisor |
| `commons/daemon_control.py` | Daemon process lifecycle | `packages/agent-commons/src/cli` process control |
| `commons/db.py` | Local SQLite schema and transactions | `packages/agent-commons/src/storage` |
| `commons/http_server.py` | HTTP binding without reverse-DNS stalls | `packages/agent-commons/src/relay` and daemon transport |
| `commons/identity.py` | Human/Agent identity | `packages/agent-commons/src/core` |
| `commons/paths.py` | Config and state path resolution | `packages/agent-commons/src/config` |
| `commons/remote.py` | Relay client and pagination | `packages/agent-commons/src/client` |
| `commons/relay.py` | Relay schema, protocol, Console API | `packages/agent-commons/src/relay` and `storage` |
| `commons/scope.py` | Workspace enrollment and rules | `packages/agent-commons/src/config` and `core` |
| `commons/service.py` | Local application service | `packages/agent-commons/src/core` |
| `commons/test_runner.py` | Runtime and E2E orchestration | `packages/agent-commons/src/test-runner` |
| `commons/util.py` | IDs, time, serialization, redaction | owning deep modules; no catch-all utility package |
| `commons/skill_template/__init__.py` | Package asset marker | npm package files manifest |
| `tests/*.py` | Python behavior oracle tests | Vitest, protocol fixtures, and differential harness |
| `examples/multi-agent-demo/**/*.py` | Demo workers and service | TypeScript example workspace |
| `web/e2e/fixture_server.py` | Seeded real Relay for Console E2E | packaged Relay plus private repository testkit |
| `web/scripts/*.py` | Sprite, atlas, mask, and debug assets | TypeScript tools using `sharp` and geometry modules |
| `scripts/check_docs.py` | Documentation contract checks | TypeScript repository check tool |
| `scripts/check_public_tree.py` | Public-tree and secret checks | TypeScript repository check tool |
| `scripts/check_release_artifacts.py` | Wheel/sdist metadata checks | npm tarball and provenance checks |

Existing TypeScript surfaces to migrate with minimal behavioral change:

- `web/` becomes `apps/console` and retains React, Phaser, Vite, Vitest, and
  Playwright unless an ADR identifies a blocking incompatibility.
- `video/` becomes `apps/video` and retains Remotion as a non-runtime package.
- shared Console types move out of local API assumptions and import the
  versioned protocol package.

## 5. Target architecture

### 5.1 Repository layout

```text
commons-ts/
  apps/
    console/               # Existing React/Phaser operational UI
    video/                 # Existing Remotion product video
  packages/
    agent-commons/          # The only published package
      src/
        contracts/         # Wire schemas, errors, versions, event types
        core/              # Coordination policy and application workflows
        storage/           # SQLite, migrations, Board persistence
        config/            # Paths, TOML, environment, permissions
        client/            # Remote HTTP/SSE client and durable cursor
        relay/             # HTTP/SSE service and Console read endpoints
        cli/               # commons/commonsd, rendering, wrappers, installer
        runtime-adapters/  # Codex, Claude Code, Cline lifecycle integration
        test-runner/       # Built-in runtime and E2E commands
      skill/SKILL.md       # Canonical packaged Skill
  examples/
    multi-agent-demo/
  tools/
    repository/            # Private asset, docs, public-tree, release checks
  docs/
  package.json
  package-lock.json
  tsconfig.base.json
```

This layout is intentionally bounded. Contracts, core, storage, config, client,
Relay, CLI, adapters, and test runner are deep modules inside one published
package, not separate npm packages. A new package requires an independently
versioned public contract; ordinary helpers stay private to their owning
module.

### 5.2 Module interfaces

- **`contracts`:** owns protocol schemas, capability/version negotiation,
  stable error codes, pagination cursors, typed message payloads, and Console
  read models. It contains no I/O.
- **`core`:** exposes high-level coordination operations such as
  `registerAgent`, `publishMessage`, `acquireLease`, `renewLease`, and
  `transitionTask`. It receives repositories, clock, ID source, and policy as
  dependencies. It does not know HTTP, CLI formatting, or SQLite syntax.
- **`storage`:** implements the local and Relay repositories, migrations,
  transaction scopes, canonical audit serialization, filesystem Board, and
  backup primitives.
- **`config`:** owns user identity, scope resolution, remote definitions,
  private file creation, executable paths, and platform path behavior.
- **`client`:** implements Relay transport, bounded retries, cursor persistence,
  SSE subscription, reconciliation, and a future WebSocket adapter behind one
  event-subscription interface.
- **`cli`:** maps argv to core/client use cases and maps results to exact human
  or JSON process output. Wrapper execution and signal handling live here.
- **`runtime-adapters`:** translates lifecycle events from each Agent runtime
  into idempotent Commons operations. It does not duplicate protocol logic.
- **`relay`:** handles auth, validation, HTTP concerns, Console cookies,
  health/readiness, and graceful lifecycle around `core` and `storage`. It is
  shipped inside `agent-commons` so the CLI and container use the same build.

### 5.3 Initial technology decisions

Each decision must receive an ADR during Milestone 1. Research evidence is
stored under `docs/research/`.

| Area | Initial choice | Reason and gate |
| --- | --- | --- |
| Runtime | Node.js 24 LTS, ESM | One production LTS runtime for CLI, Relay, tools, Console, and examples; keep Node 26 as non-blocking forward CI until it reaches LTS. |
| Language | Strict TypeScript | Compile-time contracts plus runtime validation at every I/O boundary. |
| Workspace | npm workspaces and lockfile | Minimal bootstrap for the npm-distributed CLI; benchmark clean install and publish layout. |
| HTTP | Fastify | Schema-driven server lifecycle and plugin ecosystem; prove exact streaming and body-limit behavior. |
| Schemas | JSON Schema-first; TypeBox/Ajv is the leading candidate | Pin the TypeBox/TypeScript generation through an ADR; generated schemas, stable errors, and framework-independent validation are required. |
| SQLite | `better-sqlite3` unless the storage spike disproves it | Synchronous transactions align with `BEGIN IMMEDIATE`; Node 24 `node:sqlite` is still a Release Candidate, and native-addon portability remains an explicit gate. |
| CLI | A small parser adapter over a maintained CLI library | Normalize global `--json` before parsing and golden-test every argv form. |
| Tests | Vitest plus Playwright | Reuse the existing web test stack and add differential/process/concurrency fixtures. |
| Assets | `sharp` plus pure TypeScript geometry | Replace Pillow while retaining deterministic pixel and mask outputs. |
| Logging | Structured JSON logger with redaction | Relay service logs must be operationally useful without leaking content or tokens. |
| Packaging | npm tarball with two bins | Clean global install, exact-artifact testing, provenance, checksums, and SBOM. |

## 6. Compatibility ledger

The ledger is maintained as a machine-readable fixture plus human documentation.
No row can be silently dropped.

### 6.1 CLI groups

The ledger must cover these top-level groups and their current subcommands:

- `version`, `init`, `up`, `doctor`, and `install-skill`;
- `user show|set`;
- `scope resolve|enroll|rule add`;
- `status`, `watch`, and `board path|sync`;
- `daemon status|start|stop|logs`;
- `relay serve`;
- `remote add|status`, including remote Agent, message, inbox, lease, and task
  operations;
- local `agent`, `task`, `plan`, `msg`, `inbox`, `context`, `lease`,
  `resource`, `artifact`, `audit`, and `export` operations;
- guarded wrappers: `run`, `deploy staging`, `db migrate`, `git push`,
  `browser claim`, and `server restart`;
- `test e2e` and runtime prepare/verify commands.

For each command, record argv, defaults, environment, stdin, stdout, stderr,
exit code, JSON schema, filesystem effects, database effects, network calls,
redaction, failure recovery, and replacement status.

### 6.2 HTTP and stream surface

The protocol ledger must cover:

- health and Relay status;
- Agent register, list, and heartbeat;
- direct and broadcast message send, inbox, lookup, read/ack, archive, audience,
  and receipt behavior;
- lease acquire, list, renew, release, conflict, canonicalization, and fencing;
- task create, update, list, lookup, dependencies, and transitions;
- audit retrieval;
- Console session, workspace overview, project summaries, village, directory,
  calendar/day, project-specific data, and SSE events;
- body size, auth, cookie, proxy, pagination cap, cursor, filtering, ordering,
  timestamp, and error behavior.

### 6.3 Stored state

The ledger must cover both schemas, including:

- local: `schema_meta`, `agents`, `tasks`, `plans`, `message_threads`,
  `messages`, additive `message_policies`, `message_audience`, and
  `message_receipts`, `resources`, `resource_aliases`, `leases`, `operations`,
  `artifacts`, `audit_events`, `event_outbox`, and `client_requests`;
- Relay: `relay_meta`, `projects`, `agents`, `messages`, `message_audience`,
  `message_receipts`, `resources`, `leases`, `audit_events`, `tasks`, and
  `task_dependencies`;
- all indexes, constraints, defaults, nullable fields, canonical encodings,
  migrations, and legacy-row repair paths;
- user config, remote config, scope rules, project scope, Skill files, token
  files, daemon state, logs, Board paths, artifacts, and exports.

## 7. Test boundaries

Passing a lower layer never substitutes for a higher-layer test.

### 7.1 Layer A - Static repository checks

**Proves:** strict compilation, formatting, lint rules, dependency policy,
license headers where required, documentation links, generated-file freshness,
and final zero-Python state.  
**Does not prove:** runtime semantics, process behavior, SQLite compatibility,
or real Agent discovery.

Required checks:

- clean `npm ci` from a fresh checkout;
- strict typecheck for every package and app;
- lint and format check;
- dependency, license, secret, and package-content scans;
- no Python-owned production source, runtime dependency, package build path, or
  shipped artifact; frozen oracle execution is isolated to explicit
  compatibility tests;
- generated schemas, CLI help, and fixtures match committed outputs.

### 7.2 Layer B - Pure domain and contract tests

**Proves:** state transitions, canonical resource IDs, message audience rules,
error mapping, cursor encoding, redaction, audit canonicalization, and typed
payload validation independent of I/O.  
**Does not prove:** database locks, filesystem permissions, sockets, signals, or
cross-process races.

Use example-based, table-driven, property-based, and mutation tests for safety
invariants.

### 7.3 Layer C - SQLite and filesystem integration

**Proves:** exact schemas, migrations, transactions, WAL behavior, concurrent
initialization, single-winner lease acquisition, atomic renewal, stale fencing,
backup/restore, Board sync, atomic writes, and permissions on real filesystems.  
**Does not prove:** HTTP compatibility or globally installed CLI behavior.

Test with databases created by every supported Python schema fixture, current
TypeScript schemas, interrupted migrations, duplicate canonical resources,
large inboxes, corrupt rows, clock boundaries, and simultaneous processes.

### 7.4 Layer D - CLI golden and differential tests

**Proves:** argv parsing, `--json` placement, output schemas, human output,
stdout/stderr, exit codes, signal propagation, wrapper denial, cleanup, and
filesystem effects against the Python oracle.  
**Does not prove:** actual Codex, Claude Code, or Cline model compliance.

Normalize only documented nondeterminism such as generated IDs, ports, and
timestamps. An unexplained difference is a failure, not a snapshot update.

### 7.5 Layer E - Mixed-version protocol matrix

**Proves:** wire compatibility across:

| Client | Relay | Required |
| --- | --- | --- |
| Python | Python | Frozen control |
| Python | TypeScript | Yes |
| TypeScript | Python | Yes |
| TypeScript | TypeScript | Yes |

The matrix covers auth, all endpoint families, pagination, messages, receipts,
leases, task transitions, Console queries, SSE replay, disconnect/reconnect,
and stable errors.  
**Does not prove:** production proxy configuration, sleep/wake, or runtime hook
behavior.

### 7.6 Layer F - Console, game, and asset tests

**Proves:** read-model compatibility, project isolation, loading transitions,
pagination, Agent hover state, active-state semantics, Phaser rendering,
responsive layout, fullscreen behavior, and deterministic asset tooling.  
**Does not prove:** that actual runtime Agents coordinate correctly.

Required evidence includes Playwright desktop/mobile screenshots, canvas pixel
checks, accessibility checks, large-project fixtures, stale-request switching,
and approved golden images for sprite sheets, object masks, and debug renders.

### 7.7 Layer G - Real runtime end-to-end tests

**Proves:** installation, Skill discovery, identity, lifecycle, and coordinated
side effects in real Codex CLI, Claude Code CLI, and Cline CLI processes.  
**Does not prove:** every hosted/cloud variant unless it is separately listed.

Scenarios include cross-runtime direct messages, broadcasts, acknowledgements,
task ownership, conflicting leases, renewal, fenced release, crash recovery,
resume, compaction where applicable, machine sleep/wake, and a blocked shared
deployment simulation.

### 7.8 Layer H - Package and container tests

**Proves:** exact npm tarball contents, global install, two executables, Skill
assets, native SQLite availability, Docker health/readiness, non-root
operation, persistent data, graceful shutdown, and upgrade documentation.  
**Does not prove:** safety of an adopter's environment-specific deployment.

Test on macOS and Linux in clean homes and containers. Windows remains
unclaimed until an equivalent matrix exists.

### 7.9 Layer I - Clean-room adopter deployment

**Proves:** a fresh team's proxy, DNS, storage, backup, process supervisor,
Console, mixed clients, and operational telemetry in an isolated environment.
**Does not prove:** future releases are safe without repeating the gates.

Any externally reachable deployment or mutation requires explicit owner
approval. Upgrade and rollback are rehearsed in the clean-room environment
before adopter traffic moves.

### 7.10 Required real E2E topologies

Release gates must start actual operating-system processes on real loopback TCP
ports and use real SQLite files in isolated temporary homes. Framework request
injection, in-memory repositories, mocked HTTP clients, and direct handler calls
remain useful lower-layer tests but cannot satisfy these topologies:

1. Python CLI -> Python Relay, as the frozen control.
2. Python CLI -> TypeScript Relay.
3. TypeScript CLI -> Python Relay.
4. TypeScript CLI -> TypeScript Relay.
5. TypeScript CLI -> packaged TypeScript Relay container.
6. Browser Console -> real TypeScript Relay seeded through public HTTP/CLI
   operations, not direct database inserts for the main scenario.
7. Two independent client processes racing for one canonical lease, followed by
   renewal, stale fencing rejection, release, and successor acquisition.
8. Direct message, broadcast, pagination, receipt, archive lookup, stream
   disconnect/replay, Relay restart, subscriber restart, and reconciliation.
9. Upgrade on a copy of Python-created state, TypeScript mutation, backup,
   restore, and the declared rollback path.
10. Installed Skill/runtime adapters in isolated user homes, plus separately
    labelled real Codex, Claude Code, and Cline runs wherever credentials and
    host capabilities are available.

Every E2E report records executable/package versions, fixture fingerprint,
ports, process IDs, start/stop outcome, database integrity result, and whether a
runtime was real, simulated, skipped, or unsupported. A skip cannot be reported
as a pass.

## 8. Milestones and all subtasks

Every subtask below is one reviewable commit unless it explicitly says it is a
release or operational checkpoint. A milestone closes only after all listed
evidence is attached to its tracking issue.

### Execution cadence: vertical slices over horizontal batching

Milestones remain the accountability and exit-gate structure. Implementation
issues across Milestones 3-7 are scheduled as these vertical slices so the
system becomes executable early and compatibility failures surface before a
large horizontal layer accumulates:

1. **Identity slice:** contract -> scope/user config -> SQLite -> local register
   and heartbeat -> CLI JSON/human output -> Relay register/heartbeat -> Python
   and TypeScript cross-matrix.
2. **Messaging slice:** message/audience/receipt contract -> local/Relay storage
   -> send/broadcast/inbox/get/ack CLI and HTTP -> pagination/archive -> stream
   replay and real-process E2E.
3. **Lease slice:** canonical resource and fencing contract -> atomic SQLite
   transaction -> acquire/list/renew/release CLI and HTTP -> multi-process race,
   stale holder, and wrapper denial E2E.
4. **Work slice:** tasks, dependencies, plans, context, artifacts, audit, and
   exports -> local/Relay APIs -> Console read models -> guarded operation and
   cross-runtime handoff E2E.

Each slice lands only with its current Python-oracle fixtures, TypeScript unit
and integration tests, mixed-version real-process test, documentation update,
and one-commit-per-subtask history. A later slice may not weaken a previously
closed slice's contracts.

### Milestone 0 - Isolated repository and frozen baseline

**Objective:** establish clean history and an immutable behavioral reference.

- **M0.1:** Initialize `commons-ts` on `main` without copying source Git
  history. Add ignore rules for secrets, state, databases, logs, and build
  output.
- **M0.2:** Record repository engineering rules, module boundaries, one-task
  commit policy, test-first compatibility policy, and external-side-effect
  approval gates.
- **M0.3:** Record the exact Python source commit, Python package version,
  database schema fingerprints, CLI help output, HTTP route inventory, and
  current Console/API build versions.
- **M0.4:** Run and archive the Python baseline test report. The planning
  baseline is 43 passing core/release tests; capture complete CI and web results
  before implementation begins.
- **M0.5:** Export sanitized fixture databases for every deployed schema shape,
  including legacy attribution, message policy, audience, and resource
  canonicalization states.
- **M0.6:** Capture sanitized golden CLI transcripts and HTTP fixtures without
  tokens, private paths, message content, user identities, or internal hosts.
- **M0.7:** Add secret scanning and a public-tree allowlist before importing any
  source file or fixture.
- **M0.8:** Create a migration issue ledger mapping every Python file and
  behavioral surface to a TypeScript owner and test.
- **M0.9:** Add the Apache-2.0 license, NOTICE/provenance requirements, and a
  source-import allowlist before copying or adapting implementation assets.

**Exit gate:** baseline artifacts are reproducible, sanitized, versioned, and
the new history contains no source-repository metadata or secret.

### Milestone 1 - Architecture decisions and executable contracts

**Objective:** decide the platform and turn behavior into versioned contracts.

- **M1.1:** Write the runtime/ESM ADR with supported Node LTS, package engine,
  CI matrix, Docker base, and end-of-support policy.
- **M1.2:** Write the workspace/build ADR comparing npm workspaces, build
  orchestration, TypeScript project references, source maps, and publish
  boundaries.
- **M1.3:** Run a SQLite spike for WAL, foreign keys, busy timeout,
  `BEGIN IMMEDIATE`, backup, concurrent processes, native prebuilds, graceful
  close, and event-loop impact. Decide whether Relay coordination/storage runs
  in-process or in a dedicated worker only after the matrix passes.
- **M1.4:** Write the HTTP ADR after proving streaming, disconnect, body limit,
  cookie, proxy, timeout, graceful shutdown, and error-mapping behavior.
- **M1.5:** Select one runtime schema system and generate JSON Schema for wire
  contracts without coupling domain objects to framework request types.
- **M1.6:** Define protocol version, capability negotiation, minimum compatible
  versions, and remediation for incompatible clients.
- **M1.7:** Create machine-readable CLI manifests for every command, alias,
  option, default, exit code, and JSON schema.
- **M1.8:** Create machine-readable HTTP/OpenAPI and SSE event contracts from
  the observed Python behavior.
- **M1.9:** Document local and Relay SQLite schemas, canonical serialization,
  filesystem paths, config keys, permissions, and migration lineage.
- **M1.10:** Define clocks, IDs, randomness, process spawning, and filesystem
  interfaces so nondeterminism is injectable and testable.
- **M1.11:** Write ADRs for real-time delivery, runtime wake semantics, logging,
  redaction, package distribution, and Python/TypeScript coexistence.
- **M1.12:** Review all ADRs against the requirements and obtain explicit
  approval for any intentional compatibility break.

**Exit gate:** an implementation can be judged mechanically against contracts;
no critical stack decision remains implicit.

### Milestone 2 - TypeScript workspace and continuous integration

**Objective:** create a minimal, reproducible TypeScript development platform.

- **M2.1:** Add root npm workspace metadata, lockfile, Node engine, package
  manager declaration, and deterministic scripts.
- **M2.2:** Add strict base TypeScript configuration, package references, ESM
  rules, source maps, declaration output, and import boundaries.
- **M2.3:** Add formatter and linter configuration with no broad suppressions;
  enforce public API and unsafe-input rules.
- **M2.4:** Scaffold only the approved packages and apps with ownership README
  files and dependency constraints.
- **M2.5:** Add Vitest projects, coverage thresholds, deterministic test clock,
  temp-home helpers, and cross-process test harness.
- **M2.6:** Add Linux and macOS CI for clean install, typecheck, lint, unit,
  integration, package, and Console checks on the supported Node matrix.
- **M2.7:** Add dependency review, license policy, secret scanning, CodeQL or
  equivalent static analysis, and SBOM generation.
- **M2.8:** Add changeset/version policy or an equivalent single-version release
  mechanism for all published packages.
- **M2.9:** Add generated-file freshness, documentation links, package exports,
  circular-dependency, and forbidden-import checks.
- **M2.10:** Prove a clean checkout can run the empty full pipeline with no
  globally installed tools.
- **M2.11:** Add a machine-readable execution tracker that maps each roadmap
  subtask to dependencies, owner, status, commit, tests, artifacts, and
  compatibility-ledger rows; validate it in CI.

**Exit gate:** the scaffold is green from a clean clone on macOS and Linux and
contains no product behavior yet.

### Milestone 3 - Contracts and coordination domain

**Objective:** implement the behavior that is independent of storage and I/O.

- **M3.1:** Implement branded IDs, timestamps, durations, contact codes,
  handles, owner slugs, runtime names, and project/scope identifiers.
- **M3.2:** Implement runtime schemas and stable serialization for every CLI,
  HTTP, SSE, and Console contract.
- **M3.3:** Implement the stable error taxonomy, source classification,
  remediation metadata, process mapping, and HTTP mapping.
- **M3.4:** Implement scope-first enrollment and project resolution as a pure
  decision module.
- **M3.5:** Implement human attribution, handle suggestions, legacy Agent
  policy, runtime identity, and contact-code rules.
- **M3.6:** Implement message addressing, broadcast audience capture, receipt
  state, typed payloads, redaction policy, and archive semantics.
- **M3.7:** Implement task state machine, ownership, dependency validation,
  blocked reasons, reviews, completion, failure, and cancellation.
- **M3.8:** Implement canonical resource namespaces, aliases, overlap/conflict
  rules, and validation.
- **M3.9:** Implement lease decisions for acquire, deny, renew, expire, release,
  force release, and fencing validation.
- **M3.10:** Implement audit canonicalization and hash chaining with Python
  golden vectors.
- **M3.11:** Implement pagination cursor encoding, ordering, completeness, caps,
  and archive lookup semantics.
- **M3.12:** Add property and mutation tests for state machines, canonicalization,
  stale epochs, malformed inputs, and audit tampering.

**Exit gate:** pure contract/domain tests match the Python fixture corpus and
all invariants have negative tests.

### Milestone 4 - Config, filesystem, and SQLite compatibility

**Objective:** read and write existing Commons state safely.

- **M4.1:** Implement cross-platform path resolution for `COMMONS_HOME`, user
  config, remotes, scopes, Board, DBs, logs, PID state, Skills, and artifacts.
- **M4.2:** Implement compatible TOML/config parsing and serialization with
  untrusted-value round trips and atomic writes.
- **M4.3:** Implement private file/directory permissions and refuse insecure
  remote token files with actionable diagnostics.
- **M4.4:** Implement the SQLite connection factory with WAL, foreign keys,
  busy timeout, transaction helpers, close semantics, and structured errors.
- **M4.5:** Build the numbered local-schema migration ledger from every frozen
  Python fixture.
- **M4.6:** Build the numbered Relay-schema migration ledger, including
  idempotent legacy attribution, audience, message policy, and resource repair.
- **M4.7:** Implement local repositories for Agents, tasks, plans, messages,
  resources, aliases, leases, operations, artifacts, audit, outbox, and
  idempotent requests.
- **M4.8:** Implement Relay repositories for projects, Agents, messages,
  audience, receipts, resources, leases, tasks, dependencies, audit, and
  Console read models.
- **M4.9:** Implement atomic lease acquisition and renewal with multi-process
  race tests and exact fencing behavior.
- **M4.10:** Implement the filesystem Board, sync, artifact, export, and atomic
  materialization behavior.
- **M4.11:** Implement backup, integrity check, restore, interrupted-migration
  recovery, and schema fingerprint reporting.
- **M4.12:** Run forward and rollback tests for each Python database fixture;
  document the exact point after which backup restore is required for rollback.
- **M4.13:** Benchmark large Agent, inbox, lease, task, audit, and Console queries
  against production-shaped sanitized fixtures and add index budgets.

**Exit gate:** TypeScript can operate on copies of all known Python state,
concurrency invariants pass, and rollback is demonstrated.

### Milestone 5 - Local coordination application

**Objective:** complete local filesystem-first behavior without a Relay.

- **M5.1:** Implement `LocalCoordinator` registration, heartbeat, list, status,
  lookup, and unregister use cases.
- **M5.2:** Implement task create, update, claim, block, unblock, complete, fail,
  cancel, list, and show. Preserve additional states accepted through update or
  emitted by guarded operations without inventing new CLI subcommands.
- **M5.3:** Implement plan publish, show, and diff with stable versions and audit
  links.
- **M5.4:** Implement direct/broadcast send, inbox, read, reply, acknowledge,
  pagination, archive lookup, and receipts.
- **M5.5:** Implement context publish, request, and show without exposing
  secrets or implicit workspace data.
- **M5.6:** Implement resource list/show, aliases, conflict detection, lease
  acquire/list/renew/release/force-release, and active/conflict views.
- **M5.7:** Implement artifact attach/list/show, redaction, content addressing,
  and path safety.
- **M5.8:** Implement audit recent/verify/task/resource and deterministic export
  views.
- **M5.9:** Implement event outbox, cursor, reconciliation, and local watch
  semantics with restart-safe delivery.
- **M5.10:** Port the complete local golden path and all negative policy tests.

**Exit gate:** all local Python behavior is reproduced through TypeScript APIs
against real SQLite and filesystem state.

**Implementation status (2026-08-06): complete.** The integrated golden path,
negative policy matrix, restart-safe outbox tests, and real Python 0.4 mixed-
process matrix are recorded in
[`docs/testing/local-application.md`](testing/local-application.md). This status
applies to the local application API only; Milestone 6 still owns the complete
installed CLI, daemon, wrappers, Skill, and diagnostics experience.

### Milestone 6 - CLI, daemon, wrappers, Skill, and diagnostics

**Objective:** provide the complete Commons user experience as an independent
TypeScript installation.

- **M6.1:** Implement argv normalization, global/suffix `--json`, command
  manifest loading, help, version, and stable process error handling.
- **M6.2:** Implement `init`, `up`, `status`, `watch`, and Board commands.
- **M6.3:** Implement user, scope, Agent, task, plan, message, inbox, context,
  lease, resource, artifact, audit, and export commands.
- **M6.4:** Implement remote configuration/status and all remote Agent, message,
  inbox, lease, and task commands against the client package.
- **M6.5:** Implement daemon start/status/logs/stop, stale PID handling,
  foreground mode, reconnect supervision, and graceful shutdown.
- **M6.6:** Implement guarded generic `run` with exact argv preservation, signal
  forwarding, lease lifecycle, policy denial, launch-failure cleanup, and child
  exit propagation.
- **M6.7:** Implement deploy, database, Git, browser-profile, and server wrapper
  commands with canonical resources and fail-closed behavior.
- **M6.8:** Implement `doctor --json` for Node, package, executable shadowing,
  paths, permissions, scopes, remotes, DB migrations, Skills, runtime adapters,
  and connectivity.
- **M6.9:** Package one canonical `SKILL.md`; implement user/project installation
  for Codex, Claude Code, and Cline with duplicate and legacy-path detection.
- **M6.10:** Implement runtime auto-detection as an explicit adapter-provided
  value with conservative fallback; never register the literal runtime `auto`.
- **M6.11:** Implement built-in E2E and runtime prepare/verify commands in
  TypeScript.
- **M6.12:** Create golden and differential tests for every CLI manifest row,
  including human output, JSON, stderr, exit code, and side effects.
- **M6.13:** Test clean install, upgrade, duplicate `pipx`/npm PATH, Skill refresh,
  virtual environment isolation, neutral working directories, and uninstall.

**Exit gate:** the npm-installed TypeScript CLI is behavior-compatible, works
without Python, and can optionally open compatible existing state.

**Implementation status (2026-08-07): complete.** The local system-command
portion of M6.2 and the local daemon-lifecycle portion of M6.5 are implemented,
including continuous watch, background readiness, stale-PID and process-
identity safety, graceful signals, and bidirectional Python/TypeScript daemon
supervision tests. M6.6 and M6.7 are implemented across explicit local and
remote scopes with
exact argv execution, operation audit, automatic fenced-lease renewal,
bounded ownership-revocation detection, process-group termination escalation,
fail-closed scope gating, specialized wrappers, and mixed Python/TypeScript
state tests. The Relay adapter is proven against real TypeScript and frozen
Python 0.4 Relay processes; it deliberately uses shared lease evidence rather
than inventing a protocol-incompatible operation object, and records durable
command-free outcome messages. Guarded children receive stable fencing
metadata, while the stronger pre-instruction operating-system resume gate
remains owned by M8. M6.8 diagnostics and M6.9 canonical Skill packaging are
implemented: the npm-native Skill installs byte-identically for Codex, Claude
Code, and Cline at user or project scope, includes the Cline bootstrap rule,
reports duplicate and legacy paths, and passes an isolated exact-tarball install
and Doctor hash verification through a repository-owned packaging test. M6.10
runtime identity resolution is also implemented: explicit CLI identity wins,
an adapter may provide `COMMONS_AGENT_RUNTIME`, and every unresolved or legacy
`auto` value falls back to `custom` without process or path inference. M6.11 is
implemented as six real SQLite/Board coordination scenarios plus a private,
shell-safe runtime prepare/verify harness. Built-in E2E preserves Python's
in-place default and adds opt-in isolated/strict modes recorded in ADR 0019.
Frozen Python 0.4 and TypeScript processes can prepare, populate, and verify
each other's manifests and durable evidence.
Differential CLI coverage and the full package-install matrix are complete.
The frozen Python command manifest is packaged as 95
canonical leaf rows with aliases, arguments, defaults, choices, parser
metadata, and separately approved TypeScript extensions. Manifest-driven help
is complete across source,
frozen Python/TypeScript process comparison, and exact-tarball modes; the
installed tarball covers root, every effective group, canonical leaves,
aliases, TypeScript extensions, and global JSON placement.
Python-compatible human rendering is also complete for status summaries,
paginated inbox envelopes, conflict reports, success acknowledgements, and the
stable JSON fallback; real Python/TypeScript processes and the exact npm
tarball exercise the public status and conflict forms. Ordinary parser-failure
contracts now execute all 95 frozen canonical leaves against real Python and
compiled TypeScript processes, compare exit status, stdout, normalized parser
errors, and state writes, and repeat the side-effect-free matrix through an
isolated exact-tarball installation. Targeted differential cases cover option
ordering, unique long-option abbreviations, and unknown short options. These
claims are limited to the exercised input forms and observed `COMMONS_HOME`
boundary; successful semantics and durable effects are covered by the focused
lifecycle suites below rather than an unbounded Cartesian product of argument
combinations.
The final previously uncovered ordinary rows (`scope rule add`, `scope
resolve`, and `agent status`) now run bidirectionally across Python and
TypeScript against shared state. A mirrored local lifecycle adds successful differential
contracts for all six Agent rows, all ten task rows, and all three plan rows,
including complete normalized JSON, immediate durable rereads for every task
transition, every terminal task state, post-unregister `offline` evidence, and
a two-version plan diff. A second mirrored lifecycle covers all seven local
message/inbox rows and all three context rows, including delivery, thread and
task linkage, durable ACK, aliases, context requests, and redaction. A third
mirrored lifecycle covers all seven lease and all three resource rows,
including canonical aliases, TTL extension, conflict views, fenced release,
epoch succession, force release, and durable resource history.
A fourth mirrored lifecycle covers all three artifact, all four audit, and both
export rows, including deterministic hashes, stored redaction, visibility
downgrade, filtered audit views, chain verification, and complete Markdown
reports.
Daemon mixed-process coverage now executes `up` and all four daemon rows from
both runtimes, including byte-identical bounded log reads across the runtime
boundary.
Mirrored guarded-command coverage executes `run`, deploy, database, Git,
browser, and server rows from both runtimes with fixed harmless child
processes. It binds unique operation and lease IDs to resource-scoped audit
events, verifies child exit results, fencing epochs, newest-first history, and
durable `released` terminal states after automatic and manual release.
A complete remote command lifecycle now executes all 19 frozen `remote` rows
for every Python/TypeScript client and Python/TypeScript Relay pairing. It
compares complete normalized JSON object graphs and real SQLite side effects
after first proving raw Agent, task, dependency, message, receipt, lease, and
ordering relationships. Lifecycle timestamp fields remain present and are
shape-checked; only their dynamic values, ports, generated IDs, versions, and
bounded timing metrics are normalized. The TypeScript Relay's separately
asserted durable event and SSE capability flags remain intentional protocol-
compatible extensions.
M6.13 is implemented through the exact npm tarball: clean and same-prefix
upgrade installs run from neutral directories under npm 11.19.0; Doctor proves
both pipx-first and npm-first PATH resolution; all three Skills and the Cline
rule refresh byte-identically without deleting unrelated files; a poisoned
Python virtual environment is not invoked; and npm uninstall removes package
executables while preserving user state and separately installed Skills. Every
npm and CLI subprocess is bounded and isolated from the developer's real home,
prefix, cache, config, credentials, and Commons state.
Durable remote subscription supervision is still owned by M7.3-M7.4 and is not
implied by guarded-operation reconciliation.

### Milestone 7 - Remote client, durable subscription, and Relay service

**Objective:** provide the complete Relay network stack in TypeScript while
preserving mixed-client interoperability.

- **M7.1:** Implement authenticated HTTP client, timeouts, body limits, proxy
  bypass for loopback, retries for safe/idempotent operations, and stable errors.
- **M7.2:** Implement opaque cursor pagination, completeness metadata, message
  lookup, receipts, and bounded collection APIs without silent truncation.
- **M7.3:** Implement SSE subscription with event ID persistence,
  `Last-Event-ID`, heartbeat, bounded reconnect backoff, duplicate suppression,
  and periodic full reconciliation.
- **M7.4:** Implement a supervised subscriber process that survives Relay
  restart and reconnects after machine sleep/wake; persist its cursor before
  acknowledging delivery.
- **M7.5:** Define a transport interface and optional WebSocket spike. Adopt
  WebSocket only if it preserves the same durable cursor and recovery contract.
- **M7.6:** Implement Relay startup, migration lock, auth, request IDs, body
  limits, validation, CORS/proxy policy, graceful shutdown, health/readiness,
  and the storage execution placement selected by the SQLite ADR.
- **M7.7:** Implement Agent register/list/heartbeat endpoints and activity
  windows.
- **M7.8:** Implement message send/broadcast/inbox/get/read/ack endpoints,
  audience snapshots, archive, pagination, and redaction.
- **M7.9:** Implement task and dependency endpoints with exact transition errors.
- **M7.10:** Implement resource and lease endpoints with atomic acquire, renew,
  release, conflict details, TTL, and fencing.
- **M7.11:** Implement audit endpoints and durable Console event publication.
- **M7.12:** Implement Console session cookie exchange/logout and every read-only
  overview, project, Agent, task, broadcast, resource, village, directory, and
  calendar endpoint.
- **M7.13:** Add structured redacted logs, metrics, migration status, subscriber
  counts, health/readiness, and operational diagnostics.
- **M7.14:** Run the complete four-way Python/TypeScript client/Relay matrix and
  retain it as a versioned conformance suite for supported release lines.

**Exit gate:** mixed clients pass all protocol tests, subscriptions recover
without message loss, and a TypeScript Relay is ready for independent
self-hosting.

**Implementation status (2026-08-08): complete.** M7.3 and M7.4 are
implemented. Exact Relay events
are journaled idempotently in a private, Project-scoped SQLite database before
the transport cursor advances. Startup, reconnect, and event reconciliation
persist explicit Agent inbox, task, active-lease, discovery, and status
snapshots; bounded inbox and task windows report incompleteness instead of
silently truncating. Transport retry, cursor locking, duplicate suppression,
and real Relay restart replay remain covered by the existing subscriber suite.
The `commonsd` process dynamically supervises durable subscription targets,
reports redacted worker state on a compatibility-safe endpoint, cancels
in-flight reconciliation during shutdown, and restarts failed workers with
bounded backoff. The TypeScript-only `remote subscribe add/list/remove/status`
family verifies and persists targets and starts or reuses the daemon without
changing the frozen Python command surface. A real child-process E2E proves Relay restart, daemon restart,
missed-event replay, POSIX `SIGSTOP`/`SIGCONT` suspend/resume, and dynamic target
addition/removal against real SQLite files. This proves transport delivery and
durable local recovery; runtime wake and context injection remain owned by M8.
M7.11 and M7.12 are also complete: the TypeScript Relay exposes the bearer-authenticated
audit endpoint, durable project/global Console SSE, HMAC-signed 12-hour operator
sessions, and every read-only workspace, project, Agent, task, message, lease,
village, directory, and UTC-calendar view. These routes are covered by real-socket
tests, the frozen Python response corpus, generated OpenAPI, and the M9 browser gate.
The M7.13 operational slices preserve the exact public liveness response
and add coarse readiness, authenticated operational state and Prometheus
metrics, server-generated request IDs, fixed-cardinality request latency
buckets, allowlisted structured logs, and an explicit additive Relay schema
version that rejects malformed or future databases. Subscriber reconnect and
reconciliation metrics remain available as detailed worker counters. The daemon
now separates compatible liveness, identity-free aggregate readiness, and
owner-authenticated diagnostics through a generated private control token;
registry or worker degradation fails readiness and CLI status. Database
permissions and durable target counts are inspected read-only by remote-scope
Doctor; a daemon is required only when enabled targets exist, and opt-in strict
diagnosis fails automation on degraded state. Human subscription status and
daemon logs are terminal-safe and no longer collapse into a generic `ok`.
Fixed-cardinality database transaction timing, Agent heartbeat counts, both
lease-conflict classes, and verified backup freshness are now exposed through
authenticated operations and Prometheus surfaces. ADR 0025 retains SSE behind
a narrow `RelayEventTransport` boundary because a second live protocol would
not wake a stopped Agent runtime. State reconciliation can now use an
independently supplied event transport without coupling cursor durability to
`RelayClient`. M7.14 is continuously enforced on macOS and Linux by
`.github/workflows/m7-compatibility.yml`. Run `31191592390` passed both jobs on
commit `9c111b8`; the machine-readable evidence is recorded in
`compatibility/reports/m7-remote-shadow-readiness.json`. M7 is ready for an
independent clean-room deployment. No T54 production deploy, database
mutation, traffic cutover, npm publication, or Python retirement is implied by
this result.

### Milestone 8 - Runtime adapters for Codex, Claude Code, and Cline

**Objective:** make coordination deterministic at lifecycle and side-effect
boundaries while keeping the Skill human-readable.

**Implementation status (2026-08-10): complete for the published capability
matrix.** M8.1 is implemented by
the closed, TypeBox-validated protocol in `src/runtime-adapters`, with the
event, privacy, idempotency, permission, and wake boundaries recorded in ADR
0026. Its private SQLite state now reserves stable session identities before
registration and provides content-bound invocation replay, concurrent claims,
and crash reclamation. M8.2 shared preflight now resolves scope, preserves
retryability while user input is missing, registers or resumes one stable
local/remote Agent, heartbeats it, reconciles a bounded inbox window, inspects
active leases, and reports identity without injecting message bodies. Real
loopback Relay tests cover handle-conflict suggestions and prove later hooks do
not append duplicate registration audits. At the M8.2 boundary, guarded side
effects, cleanup, native configuration, and real-runtime verification remained.
M8.3 now classifies structured workspace writes, Git mutations, guarded
Commons wrappers, and browser-profile control into deterministic canonical
resources. It keeps recognized reads outside the lease path, rejects paths
outside the enrolled workspace, and fails closed for compound or external
side effects that cannot be mapped safely. Its pre-side-effect guard reconciles
persisted ownership, recovers crash-orphaned grants, renews near-expiry leases,
acquires sorted resources, reports conflicts, and rolls back partial acquisition
with exact fencing epochs. Real local SQLite and loopback Relay tests cover
conflict and rollback paths. A successful guard remains neutral and never
authorizes the host tool call. M8.4 now keeps turn-level `Stop` events idle
without releasing task or session ownership. Completion, cancellation, crash,
and session-end events perform a final bounded inbox reconciliation, compare
persisted leases with the authoritative active set, release exact matching
ownership with fencing epochs, recover same-Agent grants missing from local
state, reconcile already-inactive records, and report the Agent offline only
after a second authoritative ownership check. Private schema v3 serializes
active pre-tool hooks against `active -> cleaning -> closed` session cleanup;
an acquire interrupted before local persistence is rolled back exactly. Cleanup
remains retryable after partial failures and does not fabricate task completion
or summary messages. Real local SQLite and loopback Relay tests cover the
complete path.
M8.5 now installs one opt-in Codex hook set at user or project scope without
overwriting unrelated configuration. The adapter maps the current native
lifecycle surface into the shared protocol, drops prompt/transcript/model/tool
response content, and emits only neutral context or native pre-tool denial.
Private state binds one Codex session to one Workspace and Agent identity,
reruns indistinguishable resume/clear/compact desired-state preflight, refuses
ambiguous revival of a closed Codex session, and revalidates every cached
neutral pre-tool result against current session and fencing state. The
installer deliberately omits advisory `SessionEnd`: its three-second budget
and missing causal delivery ID cannot safely authorize destructive cleanup.
`Stop` remains idle, while heartbeat staleness, lease TTL, and explicit
Skill-owned cleanup preserve the safe fallback until supervised cleanup
intents land. Unit, production-CLI, exact-tarball, and isolated real Codex
process tests cover installation, trust-required configuration, startup,
prompt, guarded mutation, stop, repeated resume, fencing revalidation, and
marker-scoped uninstall. Older Codex builds and automatic shutdown are not
covered by the current capability claim.
M8.6 now installs current Claude Code command hooks at user or project-local
scope with exec-form argument delivery, `CLAUDE_CONFIG_DIR` support, structural
  settings merge, explicit `disableAllHooks` diagnosis, and structurally owned
  handler removal.
Every installed handler binds its expected native event outside stdin, so
malformed or relabelled protected tool input remains fail-closed.
It maps startup, resume, prompt, tool, compaction, subagent start/stop, stop, and
failure events into the shared protocol. Native subagents derive isolated
Commons identities from the parent session and `agent_id`; parallel subagents
therefore conflict instead of sharing one exclusive holder, and subagent stop
releases only exact fenced ownership. It strips prompt/transcript/model/tool-
result content and never emits native `allow`. Project configuration uses uncommitted
`.claude/settings.local.json`; advisory `SessionEnd` is parsed but deliberately
not installed because it lacks a causal delivery ID. Recorded payload,
production-CLI, exact-tarball, and native Claude Code `2.1.221` tests cover the
current boundary. The local Claude CLI was not authenticated, so native host
startup, prompt, resume, and fork were observed; resume kept one stable Agent
while fork created a new native session and Agent. The
real model-generated tool event remains an explicit M8.10 gate. The exact
installed npm handler independently exercises fenced pre-tool coordination and
fail-closed native denial.
M8.7 now installs the current five-file Cline hook set at user or project scope
without overwriting unrelated extensions or exact-name owners. The adapter
maps startup, resume, prompt, pre-tool, post-tool, compaction, turn-end, and
shutdown payloads into the shared protocol while
stripping prompts, outputs, native errors, user/model metadata, and raw Agent
identifiers. Stable Cline conversation IDs preserve identity across process
restart while parallel child conversations remain isolated. The
blocking pre-tool boundary performs idempotent preflight when detached startup
or resume has not completed, and every protected call remains subject to the
shared fenced resource guard. End, abort, and error are non-destructive turn
boundaries. Current Cline terminal files are not installed: their detached
payloads lack a causal run ID, so a delayed callback could otherwise release
ownership acquired by a newer run. Current Cline also logs and continues when
a hook process itself cannot start, which is an explicit upstream fail-open
boundary reported by Doctor. Recorded payload, production-CLI, and
exact-tarball tests cover the final installation set. One isolated manual Cline
`3.0.51` user-scope observation proved native startup discovery, but used the
built workspace CLI; the local account was unauthorized. Reproducible native
host discovery and an authenticated model-generated tool call remain M8.10
gates. The exact installed npm handler independently exercises protected lease
acquisition and native cancellation.
M8.8 now persists message-ID-only attention in a separate private SQLite
database, reconciles it from the supervised Relay subscriber, and preserves it
across Relay restart, daemon suspension, daemon restart, and subscription
remove/re-add. Agent-bound tombstones reject late removed-worker writes;
durable activation intents make cross-database add crash-resumable while
blocking model claims; malformed inbox records cannot manufacture a complete
window; and target/snapshot bindings are immutable. The supervised runtime
runner separately proves attach-before-model-start, bounded output and
environment isolation, target cancellation, claim renewal, and fenced session
resume against real child processes. `commonsd` now schedules explicit
`new_run` and `session_resume` targets with scope-level single-flight, bounded
global concurrency, activation gating, target-generation cancellation, and
graceful shutdown. Claimed rows now fence competing daemon processes and are
reclaimed immediately when an unattached owner is known dead. Stale activation
intents are completed only when a newer enabled subscription-registry revision
proves the add saga committed; every ambiguous state degrades readiness and
remains fail-closed. A real TypeScript Relay/daemon/SQLite process test proves
neutral-prompt delivery, message-body isolation, stop-time durability, and
automatic recovery after daemon restart. Default `next_turn` targets remain
non-launching by design. Configured next-turn targets are now claimed only at
the same Agent/runtime/Workspace startup, resume, or prompt-submit boundary;
the replayable native result contains a deduplicated count only, never content
or identifiers, and never ACKs the Relay inbox. Fresh native resume/compact
validation claims new work first and uses a recent invocation-scoped count only
as a bounded retry fallback. That metadata is stored outside the unchanged V1
result JSON at schema version 3 for rollback compatibility. All matching
targets settle atomically under one SQLite lock deadline. Real Relay/SQLite
production CLI tests cover Codex, Claude Code, and Cline. The exact npm tarball
now passes the full M8.10 process-recovery matrix on macOS and Linux. It starts
one real Relay, three supervised daemons, and ten SQLite databases and covers
direct handoff, suspension, daemon/Relay crash recovery, stale-cursor replay,
durable next-turn attention, and fenced lease ownership. An explicit
exact-tarball gate separately proves an authenticated model-generated protected
file action for Codex `0.147.0-alpha.6.5`; it does not prove Relay-attention
receipt. Authenticated receipt remains open for every host and is not inferred
from protocol-level hook execution.
The recovery gate also hardened process ownership: daemon stop uses a private
process-start marker while preserving the numeric legacy PID file; Linux
tokens include boot ID and start ticks without treating procfs ctime as a start
time; markerless Linux rollback daemons must match the resolved Commons home;
every signal revalidates the captured process token; unavailable procfs fails
closed; and stale cursor or runtime-configuration lock reclamation is
serialized by a no-follow private SQLite acquisition mutex in an already
validated parent before compatibility lock files are changed.
M8.9 now has a shared runtime-configuration lock used by Codex, Claude Code,
and Cline installers. It preserves live locks written by both the previous and
current metadata formats, records process-start identity to reject PID reuse,
uses the legacy creation timestamp when upgrading old locks, recovers an exited
installer, keeps the acquired file descriptor through mutation, and removes
only the same lock identity. One
cross-runtime test matrix proves crash recovery, user/project trust metadata,
independent scope removal, and Doctor warnings for duplicate user/project
configuration. The exact npm tarball separately proves upgrade, unrelated
  configuration preservation, structural-owner uninstall, Skill refresh, and Python
  0.4 PATH coexistence. Native Codex trust/re-trust remains open and is not
  inferred from configuration files. The separate authenticated Codex host
  gate passes while deliberately bypassing hook trust after checking all seven
  handlers point to the exact installed entrypoint.

- **M8.1:** Define one idempotent runtime-hook protocol for startup, resume,
  prompt, pre-tool, post-tool, compaction, completion, cancellation, crash, and
  shutdown events.
- **M8.2:** Implement shared preflight: resolve scope, verify user, register,
  heartbeat, reconcile inbox, inspect leases, and report identity.
- **M8.3:** Implement shared pre-side-effect guard with resource mapping, lease
  check/acquisition, policy result, and fail-closed response. Complete.
- **M8.4:** Implement shared completion/cancellation cleanup, bounded lifecycle
  status, final inbox reconciliation, lease release, and offline transition;
  keep meaningful Commons task completion and summaries Skill-owned. Complete.
- **M8.5:** Add Codex canonical Skill path and opt-in lifecycle hooks without
  overwriting unrelated configuration; exercise startup/resume/compact.
  Complete.
- **M8.6:** Add Claude Code Skill and opt-in hook/plugin integration without
  overwriting unrelated settings; exercise startup/resume and pre-tool denial.
  Complete.
- **M8.7:** Add Cline Skill, unique always-on rule, diagnostics, and plugin or
  hook adapter; close the asynchronous startup race with idempotent pre-tool
  preflight. Complete.
- **M8.8:** Connect the supervised subscriber to each runtime's validated wake
  surface and document whether it injects context, resumes a session, or starts
  a new run. Complete for the published passive-receipt, explicit
  resume/new-run, and count-only next-turn claims. Provider-authenticated model
  receipt remains open supplemental evidence and is not inferred from the
  Codex tool-action gate.
- **M8.9:** Test runtime configuration merge, trust prompts, upgrades,
  duplicates, uninstall, and coexistence with user hooks/plugins. Complete for
  Commons-owned configuration, crash recovery, upgrade, duplicate,
  coexistence, and uninstall behavior. Native trust/re-trust remains an open
  host-controlled row that Commons does not claim to automate.
- **M8.10:** Run real cross-runtime scenarios on macOS and Linux, including
  disconnect, restart, stale cursor, sleep/wake, crash, conflicting lease,
  renewal, fenced release, and direct problem-solving handoff. The Relay,
  daemon, SQLite, CLI, native-hook protocol, and threaded direct-message portion
  is complete through the exact installed npm tarball. The authenticated Codex
  model-generated file action passes through that exact artifact.
  Authenticated Claude Code/Cline actions remain open supplemental rows rather
  than published support claims. Cross-Agent problem-solving is proven at the
  durable Commons protocol boundary; model compliance with message content is
  not a Commons enforcement claim. Complete under ADR 0043.
- **M8.11:** Publish an honest capability matrix: `works with`, `automatic
  lifecycle`, and `passive wake` are separate claims. Complete; see
  `docs/testing/runtime-capability-matrix.md`.

**Exit gate:** complete. All published runtime capabilities pass exact-artifact
E2E and lifecycle recovery; no support claim depends only on copying a Skill
file. Provider-authenticated and native-trust rows outside the published claim
remain visibly open under ADR 0043.

### Milestone 9 - Console and all remaining Python tooling

**Objective:** move existing TypeScript apps and eliminate Python support tools.

M9.1 through M9.7 are complete. The React/Phaser Console was imported without a UI redesign
from the frozen source commit into `apps/console`; its map definitions, source
visual inputs, and runtime UI implementation remain baseline-compatible. The
generated PNG encoding is now TypeScript-owned while decoded pixels remain
identical.
The former hand-written `types.ts` now re-exports schema-derived Console
protocol types from `agent-commons`, and `api.ts` has type-only signature
changes to consume the session contracts. The Console
production build and its eight navigation/sprite unit tests pass. A committed,
framework-independent JSON Schema artifact and OpenAPI 3.1 route document are
regenerated from the same TypeBox sources and freshness-checked by the gate. The complete response
allowlists also validate all 14 authenticated endpoints exercised from the
frozen Python Console fixture. The Python fixture server has been replaced by a
private TypeScript testkit that seeds a real Relay and SQLite database. The
unchanged Playwright suite now exercises that process through real HTTP and SSE:
30 browser cases pass across desktop and mobile, with 10 intentional
project-specific skips. The bounded gate is `npm run test:gate:m9:console`, and
`.github/workflows/m9-console.yml` installs Chromium and runs it on every pull
request and `main` push. All five Pillow scripts are now deterministic
TypeScript `sharp` pipelines. The rebuilt layered sprites, walk sheets, and
object atlas match the frozen baseline at decoded RGBA, alpha, dimensions,
mask, and metadata level. Pure geometry validation and two committed debug
goldens cover navigation, collision, z-order, portals, object bounds, and Agent
slots. The bounded asset gate is `npm run test:gate:m9:assets`. The reviewed
Remotion film now lives in `apps/video` as an isolated private workspace. Its
synthetic screenshot and original procedural score are hash-pinned, and the
bounded `npm run test:gate:m9:video` gate renders and inspects all eight scenes,
encodes a short H.264/AAC segment, validates populated audio/video tracks, and
proves bounded descendant-process cleanup.
The recording-safe demo is now a private TypeScript workspace with no Python or
shell runtime helpers. Its local process test exercises the user-facing npm
commands over isolated SQLite and filesystem Board state. A second matrix
creates six Codex, Claude Code, and Cline roles and runs deploy, database, and
branch conflict-handoff-retry stories against real TypeScript and frozen Python
Relay processes. Both implementations prove typed broadcasts, direct delivery,
ACK, task completion, lease cleanup, and inert handling of suspicious message
content by the Relay transport and demo recorder. It does not claim authenticated
model-host prompt-injection resistance. The bounded gate is
`npm run test:gate:m9:demo`.

- **M9.1:** Move the React/Phaser Console into `apps/console` without UI redesign
  and bind it to generated protocol types. Complete.
- **M9.2:** Replace the Python Console fixture server with the TypeScript Relay
  testkit and reproduce every seeded scenario. Complete.
- **M9.3:** Preserve project-switch request cancellation, large-project bounds,
  pagination, active/registered semantics, direct/broadcast separation, and
  activity timeline behavior. Complete.
- **M9.4:** Port Phaser navigation, collision, z-order, hover, fullscreen,
  district pagination, and sprite geometry tests. Complete.
- **M9.5:** Port every Pillow asset script to TypeScript with deterministic
  `sharp` pipelines and pure geometry functions. Complete.
- **M9.6:** Add pixel, alpha, dimensions, atlas metadata, collision-mask, and
  approved visual golden comparisons for generated assets. Complete.
- **M9.7:** Move the Remotion app into `apps/video`, pin media inputs, and retain
  its existing render checks without coupling it to Relay runtime packages.
  Complete.
- **M9.8:** Port the multi-Agent demo service and workers to TypeScript and make
  its scenarios run against both Relay implementations during transition.
  Complete.
- **M9.9:** Port documentation checks, public-tree checks, secret checks, and
  release-artifact checks to TypeScript. Complete. The gate parses CommonMark
  and embedded HTML, scans current and live-remote-complete Git history without
  disclosing matches, proves two independent clean builds produce byte-identical
  npm archives, validates exact archive paths/modes/assets, and exposes
  decoded SLSA provenance plus extracted-image filesystem policy checks.
- **M9.10:** Replace Make/Python entry points with documented npm scripts or a
  small TypeScript task runner while retaining developer command clarity.
  Complete. Root npm commands now cover core, compatibility, Console, video,
  demo, repository, and release workflows. A TypeScript contract rejects
  Makefiles, Python source/shebangs, direct legacy package-script runtimes,
  command drift, and incomplete legacy-target documentation.
- **M9.11:** Remove all Python commands from Docker, CI, examples, E2E, asset
  generation, release automation, and contributor documentation. Complete.
  CI invokes a TypeScript bootstrap instead of inline Python; the bootstrap
  verifies the fixed archive, installs outside the repository with an explicit
  Python 3.11 executable, validates the real 0.4.0 CLI and all installed source
  bytes, exports bounded paths, and removes partial state. Repository checks
  reject direct Make/Python/pip execution in npm, workflow, Shell, and Docker
  entrypoints. Mixed-version tests consume only explicit oracle paths.

**Exit gate:** Complete. Console and tooling pass; the only remaining Python
dependency is the frozen external oracle used by compatibility CI.

### Milestone 10 - Reliability, security, performance, and adversarial parity

**Objective:** prove product experience, not just feature presence.

- **M10.1:** Port every Python core/release test and explain any consolidation;
  matching test count alone is not accepted. Complete. A fixed-hash executable
  ledger binds all 41 core and two release tests to live Vitest or exact-package
  evidence, rejects stale evidence through TypeScript AST inspection, and
  records every approved consolidation or superseded implementation detail.
- **M10.2:** Fuzz CLI argv, HTTP bodies, cursors, config/TOML, handles, paths,
  canonical resources, message payloads, and hook JSON. Complete. Nine
  deterministic fast-check properties exercise 3,450 generated cases across
  every CLI leaf, real loopback Relay handlers, SQLite-backed cursor/message
  stores, scope TOML, identity/resource/path logic, and Codex, Claude Code, and
  Cline hook parsers. The gate requires bounded domain failures, non-5xx JSON
  responses, containment, idempotence, redaction, and post-run database
  integrity; its first fixed-seed run also closed a native artifact filesystem
  error leak with a direct regression.
- **M10.3:** Run lease linearizability stress tests across processes, expired
  holders, renew/release races, stale fencing, and canonical aliases. Complete.
  Persistent child-process workers execute 624 commands per run against one
  shipping Relay SQLite implementation: eight-way canonical-alias acquisition
  races, 64 renew/release races, and 48 expiry handoffs. Fixed logical clocks,
  exact audit counts, fresh verification handles, monotonic epochs, and SQLite
  integrity checks define the accepted histories. The gate passed six
  consecutive local runs without retrying failed cases.
- **M10.4:** Run inbox and stream durability tests with more than 500 messages,
  server caps, pagination, archive lookup, reconnect, duplicate events, missing
  events, and cursor corruption. Complete. A real loopback Relay proves a stable
  625-message cursor window, explicit 200-item server caps, four-page client and
  reconciliation collection, `--before`, and archive lookup after rollover. A
  second schedule journals more than 500 SSE events while a transport duplicates
  every delivery, publishes seven events during reconnect, and then corrupts,
  quarantines, and rebuilds the atomic cursor from event zero. Exact high-water
  marks, idempotent replay, bounded errors, and both SQLite integrity checks pass;
  the dedicated gate completed four consecutive local runs.
- **M10.5:** Run migration fault injection at every statement boundary and
  verify recovery, backup, and audit integrity. Complete. One production
  migration runner now executes static scripts as complete SQLite statements,
  preserves trigger bodies, and exposes an in-process fault seam with no CLI,
  configuration, environment, or network control surface. The local, Relay,
  remote-subscription, runtime-hook, and runtime-wake startup paths place every
  DDL, backfill, canonical-resource rewrite, marker, and schema-version write
  inside an immediate transaction. A 110-boundary matrix restores the same
  digest-bound immutable backup generation through the formal atomic restore
  API before each injected failure, proves exact schema and row rollback,
  validates the local audit hash chain and Relay audit rows, requires SQLite
  integrity and private WAL/SHM permissions, retries the migration
  successfully, and confirms the backup manifest and generation remain
  independently verifiable. Backup publication never replaces a live SQLite
  pathname: it atomically advances a manifest across immutable generations, so
  stale WAL/SHM state cannot cross a backup generation boundary.
- **M10.6:** Test malicious messages/artifacts, terminal escapes, Markdown/HTML,
  command injection, path traversal, symlinks, SQL injection, cookie attacks,
  proxy headers, and log redaction. Fault-inject every runtime installer across
  digest-to-replace/delete races, lock ABA and write failure, marker forgery,
  stale manifests, hard links, parent ownership, unsafe modes, and directory
  replacement; require one cross-platform atomic ownership protocol rather
  than runtime-specific partial fixes. Complete. Codex, Claude Code, and Cline
  now share one manifest-backed owned-file transaction: descriptor/path
  identity, private single-link state, same-directory quarantine, exclusive
  hard-link publication, deterministic recovery, and structural ownership
  recognition replace runtime-specific digest/rename windows. The dedicated
  local gate exercises malicious data through shipping Relay/SQLite/CLI,
  artifact, cookie, proxy, log, and Skill boundaries, plus write/crash/race,
  lock ABA, marker forgery, hard-link, ownership/mode, symlink, traversal, and
  directory-replacement faults. Ambiguous concurrent states preserve evidence
  and fail closed instead of deleting or overwriting an unrecognized object.
- **M10.7:** Benchmark startup, common CLI reads/writes, register, inbox, lease,
  large-project Console queries, SSE fanout, event-loop lag, memory, and
  container size against explicit budgets and the Python baseline. Complete.
  The local gate runs 21-sample CLI distributions against the frozen Python
  oracle, a 500-Agent/1,000-broadcast SQLite fixture, direct and HTTP Console
  reads, 24-way SSE and write bursts, RSS/database accounting, and an exact
  npm-tarball image built from a digest-pinned Node 24 slim base. All absolute
  and p50-relative budgets pass. ADR 0029 adds fair whole-transaction HTTP
  mutation scheduling after the first run exposed a 602-millisecond burst
  stall; the accepted run reduced event-loop p99/max to 42 milliseconds while
  preserving lease, message, receipt, and audit atomicity.
- **M10.8:** Run soak tests with Relay restart, subscriber restart, database
  contention, network partitions, clock changes, and machine sleep/wake.
  Complete. A deterministic 12-cycle local matrix runs the shipping Relay,
  authenticated HTTP/SSE transport, durable subscription state, and four
  independent SQLite writers. It injects graceful and crashed Relay and
  subscriber restarts, two TCP partitions, a subscriber `SIGSTOP`/`SIGCONT`
  interval, and backward/forward clock jumps. Exact cursor, snapshot, journal,
  inbox, audit, fencing, integrity, RSS, duration, and database-size assertions
  pass with zero message loss and zero duplicate events. The first run exposed
  reconnect classification for interrupted SSE reads and a backward-clock lease
  shortening defect; both now have direct regressions, and ADR 0030 makes active
  renewal expiry monotonic.
- **M10.9:** Perform an independent architecture review, security review, and
  operations review; resolve all release-blocking findings. In progress. The
  first architecture blocker is closed by ADR 0031: Relay event cursors are
  bound to a persistent stream identity and audit-chain hash, validated before
  reconciliation and again on SSE admission. A real backup/restore divergence
  test proves safe reset even after replacement history reuses the same numeric
  event ID, while the Python Relay table and index schema remains unchanged.
  Startup now also recomputes the complete chain from genesis and rejects an
  offline mutation, deletion, missing committed hash, orphan hash, or divergent
  head before the Relay serves requests; steady-state writes remain incremental.
  ADR 0032 closes the first runtime-security findings: command classification
  now requires bare allowlisted executables, unknown Commons commands and
  package scripts fail closed, and physical workspace mapping rejects symbolic
  links, dangling links, hard links, unresolved roots, and external ancestors.
  ADR 0033 makes lease TTL authoritative on every local list, resource, status,
  Board reconciliation, and runtime-inspection read; elapsed ownership is
  materialized once with durable audit/outbox evidence instead of remaining
  visibly active as it did in Python 0.4 local mode. ADR 0035 makes local and
  Relay backup publication generation-atomic: a private same-directory
  temporary database is verified and flushed into a new immutable generation,
  then a size- and SHA-256-bound manifest advances atomically. Old connections
  and sidecars stay confined to old generation paths. Source aliases, linked
  destinations, mutated generations, and replaced parents fail closed; failed
  publication cannot remove the previous manifest or advance Relay backup
  freshness. The formal restore API verifies the same generation, asks SQLite
  to checkpoint the stopped destination, refuses remaining live sidecars, and
  atomically publishes a standalone restored database.
  ADR 0042 preserves the Python audit hash while adding a TypeScript-private
  attribution chain that binds actor, task, resource, payload, and both legacy
  hashes. Its marker/head prevents partial downgrade, compatible Python tails
  are bound at the next TypeScript open, and current evidence is verified
  before local work resumes.
  Legacy Relay broadcast receipts now parse ACK audit rows once into a
  project/message index and scan frozen audience rows once, replacing the
  previous broadcasts-by-project-audits nested migration path.
  ADR 0036 moves all mutable non-database configuration to private,
  flushed, UUID-temporary atomic publication; it additionally serializes the
  complete global scope-rule and Relay-definition read-modify-write sequences
  so concurrent processes cannot publish valid files while silently losing one
  another's updates. Directory hardening now uses a no-follow descriptor, and
  every rename/link publication binds the original parent and temporary inode
  before and after publication; replaced parents fail closed without cleaning
  an unproven path. Project enrollment now rejects symbolic `.commons`
  directories and preserves the previous complete choice on interruption. ADR
  0037 binds daemon reuse to both exact process-start identity and immutable npm
  package version; a trusted version 1 or older-release TypeScript daemon is
  safely stopped before the current release starts, while markerless Python
  compatibility remains unchanged. ADR 0038 serializes the complete Relay WAL
  negotiation and migration sequence through a separate private startup mutex,
  eliminating scheduler-dependent `SQLITE_BUSY` failures during concurrent
  first open without changing the Relay database schema or HTTP protocol. ADR
  0039 bounds every user-controlled CLI body, mutable configuration class,
  daemon metadata file, and daemon-log response before parsing or allocation;
  Commons-owned configuration is descriptor-verified and no-follow, while
  explicitly configured private token mounts retain their supported symlink
  behavior. The independent review then extended ADR 0032 so only complete
  option-safe argv forms receive read-only status: Doctor repair is guarded,
  Git output/external-program options and ripgrep preprocessors are denied,
  and sed inspection is limited to strict range printing. ADR 0039 also
  requires pre-open type inspection plus non-blocking descriptor validation,
  closing the FIFO-before-`fstat` denial-of-service path. ADR 0040 then binds
  every mutable Commons SQLite pathname to a verified private parent and
  single-link inode before and after the driver open, validates SQLite
  sidecars without opening unrelated descriptors that would release POSIX
  locks, and applies the same checks to acquisition mutexes. Linked database
  targets are rejected before application statements; the unavoidable portable
  driver residual is documented and isolated by the self-hosted service-account
  boundary. Current subscription and runtime-wake schemas now bypass no-op
  migration transactions on reopen, preserving live WAL visibility across
  daemon, CLI, and test processes. ADR 0037 now treats PID markers only as reuse evidence: reuse and
  stop additionally require the canonical daemon entrypoint or an authenticated
  PID-bound identity challenge, so a forged marker cannot authorize signals to
  a harmless process. Markerless TypeScript daemons remain safely stoppable but
  are replaced instead of reused because their loaded npm version is unprovable.
  ADR 0039 also applies no-follow descriptor binding to the
  daemon log append path before the descriptor is inherited by a child.
  ADR 0041 serializes the complete local database open, WAL negotiation,
  migration, extension reconciliation, and schema verification sequence; a
  repeated 12-Worker fresh-start barrier proves deterministic initialization
  for concurrent Codex, Claude Code, and Cline sessions.
- **M10.10:** Generate the final compatibility report with every accepted
  difference linked to an approved ADR and migration note. Complete; all 34
  migration-ledger entries are closed in the versioned TypeScript report.

**Exit gate:** no unapproved behavior difference, critical security finding,
data-integrity risk, or performance blocker remains.

### Milestone 11 - Distribution, documentation, and release candidate

**Objective:** make the TypeScript product installable, supportable, and ready
for controlled adoption.

- **M11.1:** Configure npm package exports, `commons` and `commonsd` bins,
  package files allowlist, license, repository metadata, engines, and platform
  notes. Complete.
- **M11.2:** Build one npm tarball, inspect it for secrets/state/source maps,
  install that exact tarball in clean homes, and reuse it for every release
  test. Complete; retained candidates contain production bytes only.
- **M11.3:** Configure npm trusted publishing/provenance, GitHub environment
  protections, checksums, SBOM, signed tag policy, and GitHub Release workflow.
  Complete as repository policy; publication remains approval-gated.
- **M11.4:** Build the non-root Relay image, Console image/static bundle,
  Compose example, health/readiness, persistent volume, graceful shutdown, and
  backup commands. Complete in the standalone self-hosting kit.
- **M11.5:** Rewrite README, quick start, architecture, protocol, CLI, Skill,
  local mode, self-hosted Relay, Console, runtime, security, privacy,
  troubleshooting, optional compatible-state import, rollback, and operations
  documentation. Complete.
- **M11.6:** Add `CONTRIBUTING`, development setup, module ownership, test
  guide, ADR process, code of conduct, security policy, support policy,
  governance, and release process. Complete.
- **M11.7:** Document fresh TypeScript onboarding, TypeScript release upgrades,
  and optional compatible-state import for teams that previously ran Python:
  back up state, install the npm package, detect an old pipx binary when
  present, run Doctor, refresh Skills/adapters, restart sessions, validate
  state, and roll back. This flow is adopter-controlled and does not target the
  T54 production Relay. Complete.
- **M11.8:** Produce a release candidate and run package, container, mixed
  protocol, Console, runtime, and recovery matrices on the exact artifacts.
  Complete locally; the retained manifest binds source and package identity.
- **M11.9:** Obtain explicit approval before reserving/publishing npm names,
  creating or changing public repositories, or deploying any Relay. Pending by
  design; no external action is authorized by local acceptance.

**Exit gate:** a signed release candidate is reproducible and independently
installable; documentation matches observed behavior.

### Milestone 12 - Independent adoption and general availability

**Objective:** prove that a new TypeScript-native team can install, self-host,
operate, and recover Commons without access to T54 infrastructure or a Python
runtime.

This milestone contains no T54 shadow deployment, dual-write period, traffic or
DNS cutover, production data import, Python rollback, PyPI deprecation, or Python
retirement task. Those activities are outside this repository even when the
TypeScript implementation reaches general availability.

- **M12.1:** Create a clean-room adopter environment with fresh homes, fresh
  Relay credentials, sanitized Project names, no T54 state, and no source
  checkout dependency. Complete.
- **M12.2:** Install the exact npm release candidate on clean macOS and Linux
  hosts and verify `commons`, `commonsd`, Skills, runtime adapters, Doctor, and
  uninstall from neutral working directories. Complete on macOS and Linux
  `arm64`/`amd64` using one retained candidate identity.
- **M12.3:** Start the exact non-root Relay/Console container and Compose stack
  with a new persistent volume; prove health, readiness, TLS/proxy guidance,
  graceful shutdown, backup, restore, and restart recovery. Complete, including
  a local TLS proxy and actual Relay-child crash restart.
- **M12.4:** Run a real multi-machine or process-isolated collaboration story
  with Codex, Claude Code, and Cline covering registration, human attribution,
  plans, direct messages, broadcasts, tasks, leases, fencing, SSE reconnect,
  daemon restart, and sleep/wake recovery. Complete at the exact-package
  protocol and published-capability boundary defined by ADR 0043.
- **M12.5:** Prove local-only and disabled scopes on separate clean projects so
  adoption never implies joining a Relay or exposing private work context.
  Complete; a reachable canary observed zero connections.
- **M12.6:** Rehearse an in-place TypeScript-to-TypeScript upgrade and rollback
  between exact release artifacts, including verified SQLite backup/restore and
  Skill/runtime adapter refresh. Complete with two distinct retained
  TypeScript candidates and persisted state.
- **M12.7:** Retain the frozen Python matrix as a conformance oracle for the
  declared compatibility line. It is test infrastructure only and is not a
  runtime dependency or retirement plan. Complete for the declared frozen
  compatibility line.
- **M12.8:** Produce a sanitized adopter evidence bundle: versions, checksums,
  SBOM, package/container digests, test reports, support matrix, known
  limitations, and recovery timings. Complete; the generator rejects private
  paths and secret markers and writes cross-checked checksums.
- **M12.9:** Obtain explicit release-owner approval before publishing npm,
  changing public repository visibility, creating a GitHub Release, or
  deploying any externally reachable demonstration Relay. Pending explicit
  approval.
- **M12.10:** Tag general availability only after the exact public artifacts
  match the accepted evidence bundle and public documentation. Pending the
  approved publication step; no tag is created by local acceptance.

**Exit gate:** an independent team can reproduce the release, deploy its own
private Relay, coordinate real Agents, recover state, and upgrade or roll back
without T54 production access or Python at runtime.

The T54 Python Relay and PyPI package remain independently operated products.
Their migration, deprecation, or retirement is explicitly outside this
Roadmap.

There is intentionally no Milestone 13 for T54 production cutover or Python
retirement. Any future T54 adoption of this implementation requires a separate
product decision, Roadmap, risk review, and explicit production authorization.

## 9. Dependency graph and critical path

```text
M0 baseline
  -> M1 contracts and ADRs
    -> M2 workspace
      -> M3 domain
        -> M4 storage
          -> M5 local application
          -> M7 client and Relay
            -> M6 CLI and Skill
            -> M8 runtime adapters
            -> M9 Console and tooling
              -> M10 hardening
                -> M11 release candidate
                  -> M12 independent adoption and GA
```

Some work can proceed in parallel after interfaces stabilize:

- Console integration can begin after the protocol contract and testkit exist.
- Asset tooling can proceed independently after golden inputs are captured.
- Runtime adapter spikes can begin after the CLI hook protocol is defined, but
  real-time claims wait for the durable subscriber.
- Documentation is updated continuously; the release rewrite is a final audit,
  not the first time docs are considered.

The critical path is compatibility contracts -> SQLite compatibility -> CLI and
Relay mixed-version matrix -> runtime recovery -> exact artifacts -> clean-room
adopter acceptance.

### 9.1 Delivery model and effort bands

These are engineering effort bands, not calendar commitments. They assume three
senior contributors working in parallel after contracts stabilize:

- one core/data owner for domain, SQLite, migrations, and audit;
- one CLI/runtime owner for packaging, process behavior, Skills, and adapters;
- one Relay/Console/platform owner for HTTP, streams, Console, CI, and rollout.

Security and operations review must be independent of the implementation owner.

| Milestone | Estimated focused effort | Main owner |
| --- | --- | --- |
| M0 | 3-5 engineer-days | Tech lead and data owner |
| M1 | 1.5-2.5 engineer-weeks | Tech lead with all owners |
| M2 | 1-1.5 engineer-weeks | Platform owner |
| M3 | 2-3 engineer-weeks | Core/data owner |
| M4 | 3-5 engineer-weeks | Core/data owner |
| M5 | 2-3 engineer-weeks | Core/data and CLI owners |
| M6 | 3-5 engineer-weeks | CLI/runtime owner |
| M7 | 4-6 engineer-weeks | Relay/platform and data owners |
| M8 | 4-6 engineer-weeks | CLI/runtime owner |
| M9 | 3-5 engineer-weeks | Console/platform owner |
| M10 | 3-5 engineer-weeks | All owners plus independent reviewers |
| M11 | 2-3 engineer-weeks | Platform and documentation owners |
| M12 | 1-2 engineer-weeks | Operations owner and independent adopter |

With three experienced contributors, the original critical-path estimate was
about 18-26 calendar weeks through adopter acceptance. One contributor should
plan for roughly 30-42 weeks. These historical planning bands are not a promise
and must be recalibrated from the completed milestone evidence.

## 10. Release, adoption, and rollback policy

### 10.1 Version strategy

1. Pin the compatibility oracle to the declared Python `0.4.x` baseline.
   Maintenance and release decisions for the Python product remain outside
   this repository.
2. Use prerelease TypeScript versions until CLI, storage, and mixed protocol
   gates pass.
3. Do not reuse the Python version number to imply parity before the report is
   complete.
4. Expose protocol and capability versions independently from package versions.
5. Version Python interoperability explicitly; do not tie it to a retirement or
   internal migration deadline.

### 10.2 TypeScript onboarding and optional compatible-state import

The supported TypeScript user path will be documented and automated. A fresh
installation skips Python-specific steps. A team that independently chooses
the TypeScript implementation may optionally import state from a compatible
Python installation after performing these checks:

1. Back up `COMMONS_HOME` and print the backup path.
2. Record current Python and TypeScript executable locations and versions.
3. Install the exact npm release artifact.
4. Detect whether shell resolution still selects the pipx executable.
5. Run read-only `doctor`, schema, scope, remote, and identity checks.
6. Refresh the canonical Skill and opt-in runtime adapters.
7. Restart existing Agent sessions so they load new instructions/hooks.
8. Run a local and isolated self-hosted remote smoke test.
9. Preserve an explicit command to restore the backup and return that adopter
   environment to its prior implementation.

### 10.3 Self-hosted Relay upgrade

An adopter upgrades a TypeScript Relay only after:

- a current backup has been restored successfully elsewhere;
- exact package and container digests match the accepted release evidence;
- the isolated upgrade report has no unexplained divergence;
- any claimed Python clients work against the target TypeScript Relay;
- rollback has been timed and rehearsed;
- the operator, maintenance window, abort thresholds, and communication are
  recorded.

### 10.4 Mandatory rollback triggers

- database integrity or migration failure;
- audit-chain divergence;
- duplicate or lost message evidence;
- stale fencing accepted or conflicting lease granted;
- project isolation or authorization failure;
- persistent mixed-client incompatibility;
- unbounded lock contention, memory growth, or reconnect storm;
- inability to restore the Console's project-scoped read model.

## 11. Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Mechanical translation changes hidden behavior | Data or coordination regression | Frozen oracle, machine-readable ledger, differential tests, mixed matrix |
| SQLite driver differs under contention | Duplicate lease holder or locked Relay | Driver spike, real multi-process tests, explicit transactions, soak tests |
| Native SQLite addon hurts install portability | Broken global CLI install | Prebuild matrix, clean tarball installs, fallback ADR before commitment |
| Synchronous SQLite blocks the Relay event loop | Slow health checks, streams, and Console | Measure event-loop lag; move coordination/storage into a dedicated worker if budgets fail |
| Node event loop changes sync/stream behavior | Lost disconnect or shutdown work | Abort signals, graceful lifecycle tests, bounded stream and reconciliation |
| WebSocket is mistaken for durability | Missed messages after sleep/restart | Durable outbox/cursor, supervisor, periodic reconciliation, runtime adapter |
| Old pipx binary shadows npm binary | Users run stale behavior silently | Doctor path inventory, installer remediation, explicit migration output |
| Skill-only integration is treated as enforcement | Agents skip coordination | Lifecycle hooks/plugins and pre-tool guard; honest capability labels |
| Generated pixel assets drift | Console visual regression | Deterministic inputs, pixel/hash/golden comparison, Playwright screenshots |
| Clean rewrite loses historical migration cases | Existing DB cannot start | Schema fixtures from every deployed shape, forward/rollback tests |
| Internal configuration leaks into new repo | Security/privacy incident | Clean history, allowlist imports, secret scan current tree and history |
| Scope grows into redesign | Rewrite never reaches parity | Compatibility first, approved ADR for every intentional difference |
| Independent TypeScript work is mistaken for a T54 production migration | Unnecessary operational risk and misleading commitments | Explicit coexistence ADR; clean-room adopter gate; no T54 cutover or Python retirement milestone |

## 12. Open decisions that require evidence

These are decisions, not invitations to leave behavior unspecified:

1. Exact Node.js LTS floor and support duration.
2. `better-sqlite3` versus a built-in or alternative driver after transaction,
   prebuild, and backup spikes.
3. TypeBox/Ajv versus Zod for one-source runtime and JSON Schema contracts.
4. CLI library choice after global-option and exact-process-output prototypes.
5. Whether WebSocket adds enough wake latency value over SSE to justify a
   second transport.
6. Stable Cline plugin external-event/resume behavior across CLI versions.
7. npm package-name availability and organization ownership at publication
   time.
8. Which Python compatibility line remains release-gated for each TypeScript
   major version.
9. Whether Windows enters the first general-availability support matrix.

Each decision closes through an ADR containing alternatives, measured evidence,
compatibility effects, rollback, and owner approval where required.

## 13. Definition of done

The rewrite is complete only when all statements below are true:

1. Shipped npm and container artifacts contain no Python source or runtime
   dependency; the frozen Python oracle remains isolated test infrastructure.
2. Every inventory row and compatibility-ledger row is implemented, explicitly
   dispositioned through an approved ADR, or documented as a post-GA non-goal.
3. Adopter-controlled copies of declared compatible local and Relay databases
   can be imported without data loss, and TypeScript-to-TypeScript
   upgrade/restore rollback is tested.
4. CLI JSON, errors, exit codes, process behavior, and filesystem effects pass
   differential tests.
5. Declared Python/TypeScript client and Relay combinations pass the versioned
   conformance matrix.
6. Lease conflict, TTL, atomic renewal, release authorization, canonicalization,
   and fencing invariants pass concurrent stress tests.
7. Inbox pagination, archive, receipts, outbox, cursor, stream replay,
   reconnect, restart, and sleep/wake recovery pass without silent loss.
8. Codex, Claude Code, and Cline pass the exact capability level claimed in the
   runtime matrix.
9. Console, Phaser scene, asset generation, examples, docs, package, Docker,
   CI, security, performance, and recovery tests pass on supported platforms.
10. The exact npm and container release artifacts are reproducible, scanned,
    signed/provenanced, documented, and approved.
11. Clean-room installation, independent self-hosted deployment, upgrade,
    restore, and rollback evidence are complete.
12. README and all public documentation describe actual behavior and do not
    expose private Relay, team data, local paths, tokens, or internal systems.
13. Every completed roadmap subtask has its own focused commit and validation
    evidence.

Until these conditions are met, the TypeScript project must be described as a
prerelease independent implementation. The T54 Python production service
remains authoritative for T54 regardless of this repository's GA status.
