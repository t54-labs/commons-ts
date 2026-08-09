# Python Compatibility Baseline

**Audit date:** 2026-08-04  
**Product source commit:** `88fafd0063ecfb66eb8230ffeafa5cbefa2df353`  
**Audited worktree commit:** `2a5e0b6f2427fce81b9e3d65998424bfe4fe6945`  
**Product-code difference from source commit:** none; the worktree adds one
runtime compatibility research document  
**Python package:** `agent-commons` `0.4.0`  
**Python floor:** 3.11  
**Baseline result:** 43 Python core and release tests passed, followed by a
successful package compile check

## Purpose

This note records the observable Python surface that the TypeScript rewrite
must own. It is a source audit, not a new product specification. When this note
and a deployed behavior disagree, capture the deployed behavior as a fixture,
resolve the discrepancy through an ADR, and update the compatibility ledger.

## Product boundary

Commons currently has two coordination modes:

1. **Local mode:** a filesystem Board plus SQLite state and an optional daemon.
2. **Remote mode:** an HTTP Relay backed by SQLite, with a read-only React
   Console and an SSE event stream.

The model-facing Skill and the `commons` CLI choose the mode through explicit
workspace scope. MCP is not required. A shared Relay bearer token is a trusted
team boundary, not public multi-tenant authentication.

## Python source inventory

### Production package

| File | Observed responsibility |
| --- | --- |
| `commons/__init__.py` | Package metadata |
| `commons/board.py` | Board initialization and filesystem projection |
| `commons/cli.py` | Complete CLI grammar, dispatch, process output, wrappers |
| `commons/daemon.py` | Watch/reconciliation daemon |
| `commons/daemon_control.py` | PID, logs, launch, status, and stop lifecycle |
| `commons/db.py` | Local SQLite schema, connection settings, transactions |
| `commons/http_server.py` | HTTP server helper behavior |
| `commons/identity.py` | Human owner, slug, Agent handle, attribution |
| `commons/paths.py` | Commons home, state, config, Board, Skill paths |
| `commons/remote.py` | HTTP client, auth, pagination, error mapping |
| `commons/relay.py` | Relay SQLite schema, migrations, API, Console read models, SSE |
| `commons/scope.py` | Scope resolution, enrollment, workspace rules |
| `commons/service.py` | Local coordination application service |
| `commons/test_runner.py` | Built-in E2E and runtime smoke orchestration |
| `commons/util.py` | IDs, timestamps, serialization, redaction helpers |
| `commons/skill_template/__init__.py` | Packaged Skill asset marker |

### Tests, examples, fixtures, and tools

| File or directory | Observed responsibility |
| --- | --- |
| `tests/test_commons_core.py` | Local, Relay, CLI, migration, concurrency, Skill, runtime tests |
| `tests/test_release_artifacts.py` | Package metadata/release validation |
| `examples/multi-agent-demo/src/payment_api.py` | Demo service |
| `examples/multi-agent-demo/src/worker.py` | Demo Agent worker |
| `web/e2e/fixture_server.py` | Seeded real Relay for Console Playwright tests |
| `web/scripts/build_layered_village_assets.py` | Layered Phaser scene assets |
| `web/scripts/build_village_object_atlas.py` | Object atlas and metadata |
| `web/scripts/build_village_walk_sheets.py` | Character walk sprite sheets |
| `web/scripts/render_layered_village_debug.py` | Layer debug render |
| `web/scripts/render_village_level_debug.py` | Level debug render |
| `scripts/check_docs.py` | Documentation contract checks |
| `scripts/check_public_tree.py` | Public-tree hygiene checks |
| `scripts/check_release_artifacts.py` | Built Python artifact checks |

The rewrite is not complete while any item above still requires Python.

## Existing TypeScript surfaces

- The Console is React 19, Phaser 4, Vite 6, Vitest 3, and Playwright.
- The product video is implemented with Remotion and TypeScript.
- Console application and component code should migrate into the workspace with
  minimal visual churn. Its Python fixture and asset tools must be replaced.

## CLI contract

### Global behavior

- The package installs both `commons` and `commonsd` executables.
- `--json` can appear in any currently accepted argv position before `--`.
- Human-readable output and JSON output are separate contracts.
- Commons and unexpected failures return a nonzero code; parser/policy behavior
  includes code `2`; guarded child commands propagate the child's exit code.
- Wrapper launch failure must release any lease acquired for the attempted
  operation.
- Sensitive message and artifact content is redacted before unsafe display or
  execution contexts.

### Top-level groups

```text
version
init
up
doctor
install-skill
user
scope
status
watch
board
daemon
relay
remote
agent
task
plan
msg
inbox
context
lease
resource
artifact
audit
export
run
deploy
db
git
browser
server
test
```

### Important subcommand families

- `user show|set`
- `scope resolve|enroll|rule add`
- `board path|sync`
- `daemon status|start|stop|logs`
- `relay serve`
- `remote add|status`
- `remote agent register|list|heartbeat`
- `remote msg send|broadcast`
- `remote inbox` plus message lookup/read/ack behavior
- `remote lease acquire|list|renew|release`
- `remote task create|update|list|show`
- local `agent register|heartbeat|list|status|show|unregister`
- local task create/update/claim/block/unblock/complete/fail/cancel, list, and
  show; additional statuses can be supplied through update or emitted by
  guarded operations
- `plan publish|show|diff`
- `msg send|broadcast|inbox|read|reply|ack`
- `context publish|request|show`
- lease acquire/release/renew/force-release/list/active/conflicts
- resource list/show and alias add
- artifact attach/list/show
- audit recent/verify/task/resource
- export task/resource
- guarded generic `run`
- specialized deploy staging, DB migrate, Git push, browser claim, and server
  restart wrappers
- `test e2e` and runtime prepare/verify

The implementation phase must generate the exact command manifest from the
frozen Python parser rather than relying only on this human summary.

## Local SQLite contract

Observed connection behavior:

- write-ahead logging;
- foreign keys enabled;
- configured busy timeout;
- explicit connection closing;
- transactional initialization and mutation.

Observed tables:

| Table | Role |
| --- | --- |
| `schema_meta` | Schema metadata/versioning |
| `agents` | Local Agent identity and presence |
| `tasks` | Task ownership and state |
| `plans` | Versioned plans |
| `message_threads` | Message conversation grouping |
| `messages` | Direct and broadcast messages |
| `resources` | Canonical shared resources |
| `resource_aliases` | Alias-to-canonical mapping |
| `leases` | Resource ownership, TTL, fencing |
| `operations` | Guarded operation lifecycle |
| `artifacts` | Attached evidence and files |
| `audit_events` | Hash-chained audit records |
| `event_outbox` | Durable event delivery |
| `client_requests` | Idempotent client request records |

Required parity is broader than column presence. Defaults, nullability,
indexes, constraints, timestamp representation, canonical JSON, hash input,
transaction boundaries, row ordering, and migration behavior must be captured.

## Relay SQLite contract

Observed tables:

| Table | Role |
| --- | --- |
| `relay_meta` | Relay schema and service metadata |
| `projects` | Private Relay projects |
| `agents` | Registered remote Agents and presence |
| `messages` | Message archive |
| `message_audience` | Broadcast/direct audience snapshot |
| `message_receipts` | Read/ack state |
| `resources` | Canonical shared resources |
| `leases` | Remote lease ownership and fencing |
| `audit_events` | Relay audit history |
| `tasks` | Remote shared tasks |
| `task_dependencies` | Task dependency edges |

The Python Relay contains idempotent migration paths for previously deployed
schemas. Known cases include legacy Agent attribution, message policy, message
audience, and canonical resource repair. An active canonical-resource collision
must be rejected rather than merged unsafely.

Lease acquisition uses an immediate transaction so concurrent conflicting
acquires have one winner. Renewal is atomic and retains the lease ID and fencing
epoch. Release requires the current holder and exact fencing epoch.

ADR 0007 records two intentional TypeScript corrections to the frozen oracle:
expected acquisition and expiration denials commit their audit evidence before
the stable policy error is returned, and an explicitly supplied nonpositive or
malformed `ttl_seconds` value is rejected instead of falling through to the
default TTL. Complete-history reads also materialize elapsed leases, and
same-holder guidance retains a parsed `ttl_seconds` duration. These changes
require no schema migration, retain protocol version 1 for valid requests, and
remain explicit differential-test rows throughout the mixed-Relay support
window.

## Relay protocol inventory

### Read endpoints

- health and Relay status;
- Agent list;
- inbox, individual message lookup, and archived retrieval;
- lease list;
- audit retrieval;
- task list and individual task lookup;
- Console session status;
- Console workspace/project overview;
- Console village, Agent directory, activity day/calendar;
- project summary, Agents, tasks, broadcasts/messages, resources/leases, and
  related read models;
- Console SSE event stream.

### Write endpoints

- Console session token exchange and logout;
- Agent registration and heartbeat;
- direct and broadcast message send;
- message acknowledgment;
- lease acquire, renew, and release;
- task create and update.

### Protocol details to freeze

- bearer-token validation and private token-file permissions;
- signed `HttpOnly` Console cookie and expiry;
- request body limit and socket/request timeouts;
- stable HTTP statuses and error body fields;
- pagination maximum, opaque cursor, returned limit, and completeness flags;
- order and timestamp representation;
- loopback proxy bypass and no reverse-DNS dependency;
- SSE event IDs, `Last-Event-ID`, replay, keepalive, bounded response window,
  disconnect, and catch-up behavior.

## Presence, messages, and Console semantics

- A recently heartbeating Agent is active; registration alone is not activity.
- Current work is explicit task/status evidence, not inferred from message count.
- A project broadcast captures its audience at send time from the applicable
  active Agent set.
- Direct messages, broadcasts, receipts, and archive retrieval are distinct
  read models.
- Large project queries are bounded. A limit cap must be reported rather than
  silently pretending that a truncated window is complete.
- Console project switching must not render stale global or prior-project data
  while a new request is in flight.

## Scope, identity, and Skill behavior

- Every workspace resolves to `unknown`, `remote`, `local`, or `disabled`.
- Unknown scope requires a user decision. It must not register or broadcast.
- Remote scope records a configured Relay and project; local scope remains on
  the user's own filesystem.
- New registration requires an explicitly configured human owner. The name is
  not inferred from OS account, path, Git author, email, or hostname.
- New handles are prefixed by the normalized human-owner slug.
- Agent identity includes internal ID, readable handle, contact code, runtime,
  workspace, project, and presence.
- Existing unattributed Agents have a temporary compatibility path; new Relay
  registration is attributed.
- The packaged Skill is installed globally or per project for Codex and Claude
  Code. Current Cline work is feasible but not yet a first-class shipped target.
- A Skill is model-facing guidance, not a deterministic lifecycle process.

## Real-time and recovery contract

Current product architecture already contains durable audit/outbox state and an
SSE Console stream. The rewrite must keep these concepts distinct:

1. transport delivery (SSE or future WebSocket);
2. durable message/outbox persistence and cursor;
3. reconnecting supervisor and periodic reconciliation;
4. host runtime context injection, session resume, or new run creation.

Changing polling to WebSocket alone does not recover a terminated CLI loop or
wake a sleeping machine. Restart and sleep/wake behavior requires an external
supervisor plus a separately tested runtime adapter.

## Baseline tests observed

The 43 passing Python tests cover these categories:

- built-in E2E and runtime smoke prepare/verify;
- CLI shim/neutral-directory and global Skill installation;
- local golden path and database connection lifecycle;
- scope resolution, enrollment, global rules, and TOML round trips;
- human identity and Agent prefixing;
- wrapper policy denial, redaction, specialized resources, launch cleanup;
- resource aliases, concurrent acquire, fencing, stale epoch, atomic renewal;
- Relay Agent activity and task evidence;
- broadcast audience capture;
- Relay initialization under concurrency;
- migration behavior for Agent attribution, audience, policy, and resources;
- inbox pagination, receipts, archive, and legacy completeness;
- remote project scope and token-file permissions;
- loopback proxy and reverse-DNS independence;
- Console directory, activity calendar, and bounded large-project queries;
- remote CLI E2E;
- release distribution metadata.

This list is the minimum fixture set. The TypeScript suite must also add
fault-injected migration, larger pagination, reconnect/replay, package install,
native SQLite, real runtime, and production-shaped performance coverage.

## Current build and release surface

- Python packaging uses `pyproject.toml` and publishes `agent-commons` to PyPI.
- The source release process builds once, checks the exact artifacts, and uses
  GitHub Release plus trusted publishing where configured.
- CI currently covers Python 3.11 and 3.13 on macOS and Ubuntu.
- Web CI uses Node 22 and runs build/unit/E2E checks.
- The Relay container uses a Python 3.11 slim image, a non-root user, persistent
  `/data`, and a health check.
- The Console is statically built and served behind Caddy with Relay proxying.

The TypeScript release has its own package and container build paths and never
layers Python into its runtime artifacts. The frozen PyPI release remains an
independent product and compatibility oracle; this repository does not
deprecate it. See ADR 0034.

## Compatibility oracle rules

1. Run the frozen Python implementation as an external black-box oracle.
2. Never import Python production code into TypeScript tests.
3. Compare process, HTTP, database, and filesystem effects, not only returned
   values.
4. Normalize only declared nondeterminism: generated IDs, timestamps, ports,
   temporary paths, and cryptographic nonces.
5. Preserve raw failing outputs as private CI artifacts after redaction.
6. Every accepted difference requires an ADR, migration note, and versioning
   decision.
7. Keep the four-way client/Relay matrix for every Python compatibility line
   claimed by a TypeScript release.

## Highest-risk rewrite areas

1. SQLite concurrency and migration compatibility.
2. Lease fencing and canonical-resource collision behavior.
3. CLI output/exit/signal behavior, especially guarded wrappers.
4. Inbox pagination and durable event replay under reconnect.
5. Scope and identity defaults that could leak private work or misattribute an
   Agent.
6. Runtime lifecycle behavior that a Skill alone cannot enforce.
7. Native SQLite package installation across supported platforms.
8. Pixel asset generation and Phaser rendering after Pillow removal.
9. PATH coexistence between the old pipx executable and new npm executable.
10. Backup and rollback after a TypeScript process touches a compatible Relay
    database.

## Audit conclusion

The implementation is feasible, but it is a compatibility and data-safety
program, not a language-only refactor. The current architecture has suitable
boundaries: the CLI, local service, Relay protocol, SQLite schemas, Console,
and Skill can be implemented independently. The safe sequence is to freeze
executable contracts, prove SQLite compatibility, ship mixed-version clients
and Relay, validate real runtime recovery, then pass clean-room adopter
deployment and rollback. ADR 0034 explicitly excludes a T54 production
cutover.
