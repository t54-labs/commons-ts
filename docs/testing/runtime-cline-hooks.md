# Cline Lifecycle Hook Boundary

Commons provides an opt-in Cline lifecycle adapter in addition to the shared
Skill and always-visible bootstrap rule. The Skill and rule tell the model when
to coordinate. The adapter runs bounded preflight and fenced side-effect checks
at native Cline hook boundaries. None of these components wakes a stopped Cline
process; passive wake remains a separate capability.

The implementation follows the current official
[hook reference](https://docs.cline.bot/customization/hooks),
[CLI reference](https://github.com/cline/cline/blob/main/apps/cli/README.md),
and the Cline `3.0.51` file-hook implementation. The current capability claim is
limited to that version and its observed hook payloads.

## Install and inspect

Install the adapter at exactly one scope:

```bash
commons runtime install --target cline --scope user --json
commons runtime status --target cline --scope user --json
commons doctor --json
```

User scope follows `CLINE_DIR` and otherwise writes managed `.mjs` files under
`~/.cline/hooks`. Project scope writes under `.cline/hooks`:

```bash
commons runtime install --target cline --scope project \
  --project-dir /path/to/workspace --json
```

Project hook files contain absolute workstation-specific Node and npm package
paths. Do not commit them. Review and trust the workspace before enabling
project hooks.

Cline discovers hook files by exact event basename. Commons therefore owns
only these filenames with the `.mjs` extension:

| File | Native event | Delivery |
| --- | --- | --- |
| `TaskStart.mjs` | `agent_start` | Detached |
| `TaskResume.mjs` | `agent_resume` | Detached |
| `UserPromptSubmit.mjs` | `prompt_submit` | Detached |
| `PreToolUse.mjs` | `tool_call` | Blocking |
| `PostToolUse.mjs` | `tool_result` | Detached |

Other extensions for the same event remain untouched and Cline can run them
alongside Commons. If the exact `.mjs` path already belongs to another
integration, installation fails with `cline_hook_collision` instead of
overwriting it. Reinstall updates only files carrying the
`commons-runtime-cline-v1` marker. Uninstall removes only those files:

```bash
commons runtime uninstall --target cline --scope user --json
```

Cline discovers file hooks when a process starts. Restart existing sessions
after install, refresh, or uninstall. Installing both user and project scope
causes duplicate delivery and Doctor reports it.

## Native event mapping

The adapter parses the complete current payload surface even when automatic
installation is deliberately narrower:

| Cline hook payload | Commons event | Automatic behavior |
| --- | --- | --- |
| `agent_start` / `TaskStart` | `session_start(startup)` | Stable identity, heartbeat, bounded inbox and lease snapshot |
| `agent_resume` / `TaskResume` | `session_resume(resume)` | Refreshes the same identity |
| `prompt_submit` / `UserPromptSubmit` | `prompt_submit` | Refreshes desired coordination state |
| `tool_call` / `PreToolUse` | `tool_before` | Blocking resource mapping, fenced lease check/acquisition, native cancellation on denial |
| `tool_result` / `PostToolUse` | `tool_after` | Records only success/failure and bounded duration |
| `pre_compact` | `context_compact_before` | Parsed for SDK/plugin compatibility; current file-hook map does not execute `PreCompact` |
| `agent_end` / `TaskComplete` | `turn_stop` | Parsed only; marks the Agent idle without releasing ownership |
| `agent_abort` / `TaskCancel` | `turn_stop` | Parsed only; the current run stopped but the conversation can resume |
| `agent_error` / `TaskError` | `turn_stop` | Parsed only; the current run failed but the conversation can resume |
| `session_shutdown` / `SessionShutdown` | `session_end` | Parsed only; destructive automatic cleanup is omitted |

The adapter derives one bounded Commons session key from Cline's stable root
session and conversation/task ID. A resumed conversation therefore keeps one
Commons identity even though Cline regenerates its process-local `agent_id`.
Parallel native Agents have distinct child conversation IDs and therefore
remain separate exclusive holders. Raw Cline Agent and parent-Agent identifiers
are validated but never persisted in the hook envelope.

## Asynchronous startup race

Cline launches TaskStart, TaskResume, prompt, post-tool, and terminal file
hooks asynchronously and detached. A first tool call can therefore reach the
blocking `PreToolUse` file before TaskStart or TaskResume has finished.

Commons treats the blocking pre-tool hook as an idempotent desired-state
preflight. It can reserve/register the stable Cline Agent without an earlier
startup callback, then perform the resource guard. If a prior Cline task was
cleaned and no persisted ownership remains, the current blocking tool event can
reactivate that same session before acquiring new fenced ownership. Duplicate
detached startup delivery reuses the same session and Agent.

This closes the race for protected side effects. It does not make detached
startup delivery durable and does not wake a process after Cline exits.

## Permission and host failure boundary

Commons never authorizes a Cline tool call. A successful guard emits no
`cancel` decision. A conflict, unmapped side effect, unknown scope, missing
identity, invalid payload, coordination outage, child-process failure, invalid
child JSON, or internal timeout returns:

```json
{
  "cancel": true,
  "contextModification": "bounded reason",
  "errorMessage": "bounded reason"
}
```

The generated wrapper runs the exact npm CLI with `shell: false`, sets the
explicit runtime identity to `cline`, validates that stdout is a JSON object,
and uses an internal 110-second timeout inside Cline's current 120-second
blocking hook budget.

There is an upstream limit Commons cannot repair from a hook file: current
Cline catches hook spawn errors, timeouts, and invalid JSON, logs them, and
continues the tool call. If Cline cannot launch the Commons wrapper at all, the
wrapper cannot return `cancel`. Doctor therefore reports the installed
definition as `configured_unverified` and explicitly identifies the host
failure policy as `fail-open`. A release claim must include one real protected
tool denial, not only a current file hash.

## Destructive cleanup boundary

TaskComplete, TaskCancel, TaskError, and SessionShutdown are valid Cline files,
but current hooks deliver them detached and do not include a causal run ID that
distinguishes a delayed old callback from a later resume. End, cancel, and
error callbacks also describe one `run()` or `continue()`, not durable task
completion. Automatically releasing fenced ownership from them could corrupt
the resumed run.

The default installer therefore omits all four terminal files. It also removes
older Commons-owned copies if a development build installed them. The adapter
maps end, cancel, and error to non-destructive `turn_stop`; only a directly
supplied causal `session_shutdown` can use shared cleanup. Until a supervised,
cancellable cleanup intent is available, Cline presence becomes inactive by
heartbeat staleness and leases remain bounded by TTL or explicit Skill-owned
fenced cleanup.

## Privacy and filesystem safety

The adapter discards user IDs, prompts, attachments, model names, output text,
tool output, native errors and stacks, hook log paths, workspace remote URLs,
and raw Agent identifiers. It retains lifecycle identifiers, canonical
workspace paths, tool name/call ID, success/failure, duration, and a small
allowlist of resource-bearing tool fields. Native input is capped at 1 MiB.

Absolute paths lexically inside the native workspace are mapped onto its
canonical real path, including macOS `/var` and `/private/var` aliases. External
paths remain external and the shared mapper denies them.

Hook mutation rejects symlinked directory components, non-files, oversized
files, exact-name collisions, and concurrent Commons writers. It uses a
private exclusive lock held through its original file descriptor, records a
process owner, process-start identity, and unique lock identity, detects reused
PIDs for current and legacy metadata when the host exposes process start time,
recovers locks left by exited current- or pre-upgrade installers, verifies
content digests, uses same-directory atomic rename and mode `0600` for every
managed file, and performs marker-only removal.
The current installer does not claim an atomic CAS against non-Commons writers
between digest verification and replacement or deletion; cross-runtime
manifest ownership, simultaneous stale-lock reclaim ABA, parent ownership, and
hostile filesystem fault injection remain explicit M10.6 gates.

## Verification performed

The M8.7 boundary includes:

- recorded current payload tests for every parsed event, parallel native Agent
  isolation, stable tool-call replay, path canonicalization, privacy reduction,
  bounded context, and native cancellation;
- user/project installation, `CLINE_DIR`, exact-name collision, unrelated
  extension coexistence, idempotent refresh, marker-only uninstall, symlink,
  lock, wrapper-child failure, and invalid-child-output tests;
- production CLI tests with real local SQLite for first-tool-before-start,
  first-tool-before-resume, stable Agent identity, fenced reacquisition,
  parallel Agent conflict, expected-event binding, malformed JSON denial, and
  terminal adapter cleanup without automatic terminal file installation;
- the exact npm tarball installed into paths containing spaces and an
  ampersand, followed by execution of the generated `PreToolUse.mjs`, protected
  lease acquisition, relabelled-event denial, Doctor, and marker-only
  uninstall; and
- one manual Cline `3.0.51` user-scope observation with isolated Cline and
  Commons state and an explicit hooks directory. The host emitted repeated
  startup callbacks; Commons reduced them to one completed `session_start` and
  one stable active Agent. The host also emitted `agent_error`, but no terminal
  callback ran because the final installer omits `TaskError.mjs`. This manual
  observation used the built workspace CLI, not the exact npm tarball. The
  local Cline account was unauthorized, so no model-generated tool call
  occurred.

## What this does not prove

- A hash-current file does not prove Cline executed it; use a real protected
  denial as the enforcement gate.
- The current host can continue when the hook process itself cannot launch.
- Automatic terminal cleanup is intentionally absent until delivery is causal.
- Cline `PreCompact` is not executable through the current file-hook map.
- A configured durable subscription can inject count-only attention at the
  next startup, resume, or prompt hook. It cannot wake a stopped Cline process,
  inject into the current interactive turn, expose message content, or ACK the
  Relay inbox.
- An authenticated model-generated Cline tool call, sleep/wake, Linux, version
  range, default/custom/project host discovery, a reproducible native harness,
  and cross-runtime handoff remain M8.9-M8.10 gates.
- Production rollout remains blocked by later hardening, packaging, staging,
  and explicit cutover approval.
