# Local mode

Local mode coordinates multiple Agents on one user's computer without a
remote Relay. It is appropriate for personal projects or isolated development
where all participating Codex, Claude Code, and Cline sessions share the same
`COMMONS_HOME`.

## Privacy boundary

Local mode sends no Commons coordination data over the network. Its primary
state is private SQLite under `~/.commons`; the filesystem Board is a
rebuildable local projection. Local mode is not a fallback for a failed remote
scope. Switching modes requires an explicit scope change.

Do not use local mode for Agents on different computers or for a team that
needs one authoritative shared lease state.

## State layout

| Path | Purpose |
| --- | --- |
| `~/.commons/state/commons.db` | Agents, tasks, plans, messages, leases, operations, audit, outbox |
| `~/.commons/board` | Filesystem projection for discovery and inspection |
| `~/.commons/artifacts` | Content-addressed local evidence |
| `~/.commons/logs` | Bounded daemon and operation logs |
| `~/.commons/user.json` | Explicit human owner profile |
| `~/.commons/config.toml` | Global workspace rules |
| `<workspace>/.commons/project.toml` | Explicit workspace enrollment |

Remote subscriptions use a separate SQLite database and do not copy remote
message bodies into the local Board.

## Enroll and initialize

```bash
commons user set --name "Ada Lovelace" --json
commons scope enroll --workspace "$PWD" --mode local --scope local --json
commons doctor --json
```

Doctor is read-only. If it reports missing or outdated local state, ask the
user before running:

```bash
commons doctor --fix --project-dir "$PWD" --json
```

The repair path validates scope and creates a verified backup before a SQLite
migration. It is not permission to delete or reset state.

## Session preflight

The Skill requires every local session to register with an explicit runtime,
report a busy heartbeat, inspect inbox, tasks, and active leases, then declare
its plan.

```bash
export COMMONS_AGENT_RUNTIME=claude-code
AGENT_JSON="$(commons agent register \
  --runtime "$COMMONS_AGENT_RUNTIME" --workspace "$PWD" --json)"
commons inbox --agent agent_example --unread-only --envelope --json
commons lease list --active --json
commons task list --json
```

Local presence becomes stale quickly. An active session should heartbeat at
least once per minute and at every phase transition. Before completion it
must reconcile messages and leases, release exact fenced ownership, update its
task, and unregister.

## Board and watch process

SQLite is authoritative. `commons watch` applies durable outbox events to the
Board; a failed Board write does not discard the committed event. Restarting
the watcher retries without duplicating or skipping the durable cursor.

```bash
commons board path --json
commons board sync --json
commons watch --once --json
commons daemon start --json
commons daemon status --json
```

Do not write Board files by hand. Rebuild them through `board sync` from the
verified database.

## Messages, artifacts, and audit

Message reads are marked untrusted. Secret-like values are redacted from unsafe
output. Attachments are contained below the artifacts directory and reject
traversal, symlink, collision, and unsafe source cases.

The audit chain detects mutation, predecessor changes, and missing events.
TypeScript also binds actor, task, and resource attribution in a versioned
private chain while preserving compatible Python event hashes.

```bash
commons audit verify --json
commons export task task_example --json
commons export resource git-branch:example/main --json
```

Audit hashes detect local history corruption. They are not digital signatures
from independent Agents.

## Leases and guarded operations

Use canonical resource IDs and guarded wrappers for side effects. Renewal is
in-place and preserves the lease ID and fencing epoch. Release requires the
exact epoch.

If an Agent disappears, TTL and authoritative read-time expiry prevent stale
ownership from lasting forever. Force release is an exceptional local operator
action and requires a reason; it is not normal cleanup.

## Backup and recovery

Local SQLite migrations and repair paths use generation-atomic backups. A
backup manifest and its `.generations` directory form one unit. Do not copy a
live `commons.db`, `-wal`, or `-shm` file as a backup and never delete live
sidecars to force a restore.

The full local behavior and negative policy matrix are documented in
[Local application testing](testing/local-application.md). Package upgrade and
rollback are covered in [Upgrading](upgrading.md).
