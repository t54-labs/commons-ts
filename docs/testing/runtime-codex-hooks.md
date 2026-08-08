# Codex Lifecycle Hook Boundary

Commons provides an opt-in Codex lifecycle adapter in addition to the shared
Skill. The Skill tells the model how to coordinate. The adapter runs bounded,
deterministic Commons preflight, fencing checks, and idle transitions at native
Codex hook boundaries. Installing the Skill alone does not enable lifecycle
hooks, and the Codex installer does not claim automatic shutdown cleanup.

When a native hook succeeds, it injects a bounded identity block containing
the stable Agent ID and, for Relay scopes, the handle/contact code. The
canonical Skill adopts that identity and must not register a second Agent.
Without a native block, the Skill retains its manual preflight fallback.

## Install and inspect

Install the hook at exactly one scope:

```bash
commons runtime install --target codex --scope user --json
commons runtime status --target codex --scope user --json
commons doctor --json
```

For repository-owned configuration, run the same command with `--scope
project --project-dir <path>`. Codex requires the project to be trusted before
project hooks run. Do not install the Commons hook at both user and project
scope: Codex runs both matching handlers concurrently, and `doctor` reports
that duplicate configuration.

`doctor` can verify only that the owned definition is present and current. It
cannot prove that Codex trusted it, left it enabled, or executed it; the report
uses `configured_unverified` and directs the user to review `/hooks` in Codex.

The installer merges `hooks.json` structurally, removes only handlers carrying
the `commons-runtime-codex-v1` marker, preserves unrelated hooks and unknown
top-level fields, rejects unsafe symlink destinations, and replaces the file
atomically. Re-running the installer upgrades the owned handlers in place.
Before removing the npm package, run `commons runtime uninstall --target codex
--scope user`; it removes only marker-owned handlers and preserves unrelated
configuration.

Commons writers are serialized by an exclusive marker lock and reject a
destination digest change immediately before the atomic rename. The lock keeps
its descriptor open, records its process owner, process-start identity, and
unique lock identity, preserves live pre-upgrade locks, detects a reused PID
from the legacy timestamp when the host exposes process start time, reclaims
locks whose owner has exited, and removes only the same filesystem object it
acquired. A
non-cooperating local editor can still race the final check-to-rename syscall
window because POSIX does not expose a portable content-conditional rename.
Run installation while hook configuration is otherwise quiescent and inspect
the resulting diff. M10 owns simultaneous stale-lock reclaimer races and the
wider hostile concurrent-editor and local-filesystem fault matrix.

## Native event mapping

| Codex event | Commons event | Behavior |
| --- | --- | --- |
| `SessionStart(startup)` | `session_start` | Stable identity, heartbeat, inbox and lease snapshot |
| `SessionStart(resume)` | `session_resume` | Refreshes the same active identity; a closed session is rejected |
| `SessionStart(clear/compact)` | `session_start` | Runs a fresh desired-state preflight |
| `UserPromptSubmit` | `prompt_submit` | Refreshes bounded coordination context |
| `PreToolUse` | `tool_before` | Maps side effects, acquires or validates fenced leases, denies on uncertainty |
| `PostToolUse` | `tool_after` | Refreshes state without persisting tool output |
| `PreCompact` / `PostCompact` | compaction boundaries | Refreshes state around compaction |
| `Stop` | `turn_stop` | Marks the Agent idle but keeps task/session leases |

Commons never emits an `allow` decision. A successful `PreToolUse` result is
neutral and Codex still applies its own permission policy. A malformed,
unmapped, conflicting, or unavailable protected operation returns Codex's
native `deny` output.

## Privacy boundary

The adapter ignores prompt text, assistant messages, transcript content,
transcript paths, model names, permission metadata, tool responses, and
environment snapshots. It retains only stable lifecycle identifiers, the
canonical working directory, and a small allowlist of tool fields needed for
resource mapping. Native input is capped at 1 MiB and model-visible context is
bounded.

## Advisory session end boundary

The installer intentionally does not add a Codex `SessionEnd` handler. Codex
documents that event as advisory, limits it to three seconds, and does not
provide a causal delivery ID. A delayed event from an older connection is
indistinguishable from the current lifecycle and therefore cannot safely
release every lease owned by the stable Agent identity.

`Stop` marks the Agent idle without releasing ownership. Presence becomes
inactive through heartbeat staleness, and leases remain protected by TTL or
explicit Skill-owned completion/release. A durable, supervised cleanup intent
that can be cancelled by newer activity belongs to M8.8-M8.10; Commons does not
pretend immediate native shutdown cleanup exists before that gate.

The adapter still validates a directly supplied `SessionEnd` payload for
compatibility, but a valid one is a no-op and malformed input exits non-zero.

## Replay and revalidation

Runtime state is stored in private WAL-backed SQLite under
`~/.commons/state/runtime-hooks.db`. One Codex session ID is bound to one
Commons Workspace and one stable Agent identity. Moving the same native
session to another Workspace is rejected; start a new Codex session instead.

Turn and tool events use deterministic native identifiers. Codex does not
provide a unique delivery ID for repeated resume, clear, or compact session
events, so those boundaries rerun desired-state preflight. A delayed duplicate
may add bounded Relay load but cannot release ownership or acknowledge
messages. A Codex session explicitly closed by a future supervised cleanup is
not reactivated from an ambiguous resume; the user must start a new session.

A completed denied `PreToolUse` result may replay because it remains
conservative. A completed neutral result never acts as cached permission:
Commons reruns active-session checks, resource mapping, and exact fencing lease
validation before Codex may continue. Revalidation does not require a prior
session row, so a protected call first observed while the Workspace was
disabled cannot bypass registration and fencing after later enrollment.

## Verification performed

The automated boundary includes:

- recorded native payload tests for all mapped events and redaction rules;
- structural merge, upgrade, unrelated-hook preservation, symlink rejection,
  user/project scope, and status tests;
- production CLI tests covering startup, guarded file mutation, exact fenced
  revalidation including a changed epoch, disabled-to-enrolled replay, idle,
  repeated resume, explicit release, and refusal to revive a closed Codex
  session;
- exact npm tarball installation, hook installation, native stdin execution,
  Doctor inspection, and retained user configuration after package uninstall;
  and
- a real interactive Codex `0.147.0-alpha.1.2` process using isolated
  `CODEX_HOME`, `COMMONS_HOME`, and project state. The installed seven-event
  hook set exercised startup, prompt, fenced file mutation, post-tool, stop,
  and resume. Both turns reused one Agent and one epoch-1 lease, stopped at
  idle, and persisted no `session_end` invocation. That isolated automation
  used `--dangerously-bypass-hook-trust`; M8.9 still owns the real trust,
  disablement, definition-change, and re-trust matrix.

The older local Codex `0.135.0` build exercised startup and duplicate-scope
behavior. Commons claims only the current tested non-terminal Codex hook
surface, not universal behavior for older clients or automatic shutdown.

## Authenticated exact-package gate

The authenticated host gate is deliberately excluded from ordinary CI. It
uses model quota and reads an existing login credential, so a release operator
must opt in with both absolute paths:

```bash
COMMONS_TEST_CODEX_BIN=/absolute/path/to/codex \
COMMONS_TEST_CODEX_AUTH_FILE=/absolute/path/to/auth.json \
COMMONS_TEST_CODEX_SHA256=<independently-verified-sha256> \
COMMONS_TEST_CODEX_TEAM_ID=<expected-macos-team-id> \
npm run test:gate:m8:codex-authenticated
```

`COMMONS_TEST_CODEX_TEAM_ID` is required on macOS and omitted on platforms
without Apple code signing. A successful macOS gate verifies the pinned copy's
designated signature and expected OpenAI signing authority in addition to the
independently supplied executable digest. The report records both attestations.
The no-credential fake-host regression suite emits `fixture-codex-host` with
`authenticated: false`; it cannot satisfy the authenticated release gate.

The source credential must be a current-user-owned, single-link regular file,
must not be readable by group or other users, and must be no larger than 1
MiB. It must remain outside the npm package root. Before the package is used,
the gate extracts the exact archive and verifies that no packaged file contains
the selected credential bytes. The gate never prints the contents. It installs
that exact tarball under a path containing spaces, runs the cross-runtime
recovery matrix, and invokes only the installed Commons entrypoint for the
authenticated host check.

The host process receives a bounded environment allowlist and isolated
`HOME`, `CODEX_HOME`, and `COMMONS_HOME`. A private copy of the credential is
created with mode `0600`, held only while Codex runs, and removed before the
SQLite assertions. The selected Codex executable and its available Code Mode
host are first copied into a private `0500` directory and identified by SHA-256,
so a later path replacement cannot receive the credential. Timeouts and output
are bounded. The outer runner drains the isolated process group even after its
leader exits. Success and failure both remove the copy, exact fenced lease,
owned hooks, and temporary host root; a cleanup failure retains the private
recovery pointer instead of claiming success.

The 2026-08-08 gate passed with Codex `0.147.0-alpha.6.5`. The model created
the requested file through exactly one JSONL-reported file-change item. The
exact installed hook set recorded exactly one completed startup, prompt,
pre-tool, post-tool, and stop event; every result was neutral; the exact
canonical file resource held the epoch-1 write lease; and the local Agent ended
idle. Release is re-read from SQLite before cleanup is reported. Both SQLite
databases passed integrity checks without retaining file or randomized
privacy-sentinel content. The gate uses
`--dangerously-bypass-hook-trust` after
verifying all seven hook commands point to the exact installed entrypoint.
Native trust, definition-change, and re-trust behavior therefore remain a
separate open gate.

## What this does not prove

- A hook does not wake a stopped Codex process or inject into its current
  interactive turn. A configured subscription can add count-only attention at
  the next startup, resume, or prompt hook; the inbox and supervised subscriber
  remain authoritative.
- Native lifecycle integration does not prove model compliance with the
  Skill's higher-level planning and handoff rules.
- Production cutover remains blocked by the later cross-runtime, hardening,
  packaging, and release gates.
