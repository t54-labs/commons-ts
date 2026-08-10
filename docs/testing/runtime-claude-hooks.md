# Claude Code Lifecycle Hook Boundary

Commons provides an opt-in Claude Code lifecycle adapter in addition to the
shared Skill. The Skill instructs the model when to coordinate. The adapter
runs bounded Commons preflight, fenced side-effect checks, and idle transitions
at native Claude Code hook boundaries. Installing the Skill alone does not
enable lifecycle hooks, and the hook adapter does not wake a stopped process.

The implementation follows the current official references for
[hooks](https://code.claude.com/docs/en/hooks),
[settings](https://code.claude.com/docs/en/settings),
[environment variables](https://code.claude.com/docs/en/env-vars), and
[CLI usage](https://code.claude.com/docs/en/cli-usage). Its current native
capability claim is limited to Claude Code `2.1.221`.

## Install and inspect

Install the adapter at exactly one scope:

```bash
commons runtime install --target claude-code --scope user --json
commons runtime status --target claude-code --scope user --json
commons doctor --json
```

User scope writes `settings.json` under `CLAUDE_CONFIG_DIR`, or under
`~/.claude` when that variable is not set. Project scope writes the local,
uncommitted `.claude/settings.local.json` file:

```bash
commons runtime install --target claude-code --scope project \
  --project-dir /path/to/workspace --json
```

The project-local choice is deliberate. The installed handler contains the
absolute Node executable and npm package entrypoint for one workstation; it
must not be committed as shared project configuration. Interactive Claude Code
requires project trust before project or local hooks run.

The installer uses Claude Code's exec-form command hook with separate
`command` and `args` fields. No shell parses executable or package paths, so
spaces, apostrophes, dollar signs, ampersands, and backticks remain literal
arguments on every platform. Paths containing Claude's reserved
`${CLAUDE_...}` placeholder syntax are rejected because Claude substitutes
those values even in exec form. Each installed handler also binds its native
event through `--expected-event`; stdin cannot relabel a malformed tool event
as a non-blocking lifecycle event. It structurally merges the settings object,
preserves unrelated handlers and unknown fields, removes only handlers carrying
the `commons-runtime-claude-v1` marker, and atomically replaces the file.

`doctor` reports three distinct states:

- `not_configured`: no owned lifecycle handler is present;
- `configured_unverified`: the definition is current, but settings alone
  cannot prove that Claude Code loaded or executed it; and
- `configured_disabled`: the definition exists but `disableAllHooks` is true
  in user, project, or project-local settings. `disabled_by` lists the observed
  files.

Use Claude Code's read-only `/hooks` browser after installation or any settings
change. Installing both user and project scope causes duplicate matching hook
groups and is reported as a warning.

Before removing the npm package, run:

```bash
commons runtime uninstall --target claude-code --scope user --json
```

The command removes only Commons-owned handlers and retains other Claude Code
settings.

## Native event mapping

| Claude Code event | Commons event | Behavior |
| --- | --- | --- |
| `SessionStart(startup)` | `session_start` | Stable identity, heartbeat, inbox and lease snapshot |
| `SessionStart(resume)` | `session_resume` | Refreshes the same active identity; a closed session is rejected |
| `SessionStart(clear/compact/fork)` | `session_start` | Runs fresh desired-state preflight; a fork receives a new native session and Agent identity |
| `UserPromptSubmit` | `prompt_submit` | Refreshes bounded coordination context |
| `PreToolUse` | `tool_before` | Maps side effects, acquires or validates fenced leases, and denies on uncertainty |
| `PostToolUse` | `tool_after(succeeded)` | Refreshes state without persisting tool output |
| `PostToolUseFailure` | `tool_after(failed)` | Records only the bounded failed outcome, never the error or tool response |
| `PreCompact` / `PostCompact` | compaction boundaries | Refreshes state around compaction |
| `SubagentStart` | `session_start` | Creates a stable Commons Agent scoped to the parent session and native subagent ID |
| `SubagentStop` | `session_end` | Reconciles the subagent inbox, releases only its exact fenced leases, and reports that Agent offline |
| `Stop` | `turn_stop` | Marks the Agent idle but keeps task and session leases |
| `StopFailure` | `turn_stop` | Best-effort idle transition after a failed turn; Claude ignores hook output |

The installed `SessionStart` matcher includes `startup`, `resume`, `clear`,
`compact`, and `fork`. The current public reference includes all five and notes
that releases before `2.1.214` reported forks as `resume`. A real Claude Code
`2.1.221` process emitted `SessionStart:fork` with `source: "fork"` and a new
native session ID for `--resume --fork-session`.

Commons never emits `permissionDecision: "allow"`. A successful `PreToolUse`
result is neutral and Claude Code still applies its own permission policy. A
malformed, unmapped, conflicting, or unavailable protected operation returns
Claude Code's native `deny` result with a bounded reason.

Commons uses `prompt_id` as the stable turn identifier when Claude supplies it.
The official schema permits it to be absent before the first user input, so
compaction, stop failure, and other valid early lifecycle events remain
processable without one. Tool calls still carry `tool_use_id`, which provides
their causal identity independently of `prompt_id`.

## Privacy and filesystem safety

The adapter discards prompt text, assistant messages, transcript contents and
paths, model names, permission metadata, tool responses, native error strings,
and raw subagent IDs. It retains only lifecycle identifiers, canonical
workspace paths, and a small allowlist of resource-bearing tool fields. A
subagent session key is a SHA-256 derivation of the parent session and native
`agent_id`; two parallel subagents therefore cannot share a Commons Agent or
exclusive lease by accident. Native input is capped at 1 MiB and model-visible
context is bounded.

On macOS, aliases such as `/var` and `/private/var` can name the same workspace.
For absolute tool paths lexically contained by the native cwd, the adapter maps
the path onto the canonical cwd before enforcing workspace containment. Paths
outside the original cwd remain unchanged and are denied by the shared mapper.

Settings mutation rejects oversized files, malformed JSON, symlinked
destination directories, hard links, writable-by-others files, non-files, and
concurrent Commons writers. It uses the shared manifest-backed owned-file
transaction from [ADR 0028](../adr/0028-cross-runtime-owned-file-transactions.md):
descriptor/path identity, verified lock quarantine, private transaction state,
exclusive hard-link publication, and deterministic recovery. New Claude
settings use mode `0600`; existing safe modes are preserved. Only a structurally
complete Commons invocation counts as owned, so marker-only handlers remain
untouched.

## Advisory session end boundary

The installer intentionally omits `SessionEnd`. Claude Code documents an
event-specific reason and permits a larger configured timeout, but it does not
supply a causal delivery ID that distinguishes delayed cleanup from a later
resume of the same session. A stale callback therefore cannot safely release
current fenced ownership.

`Stop` and `StopFailure` mark the main Agent idle without releasing leases.
`SubagentStop` is installed because it carries the stable `agent_id` needed to
target one subagent identity; it releases only that identity's exact fenced
ownership. Main-session presence becomes inactive through heartbeat staleness,
while its leases remain protected by TTL or explicit Skill-owned completion and
fenced release. A durable, cancellable main-session cleanup intent belongs to
M8.8-M8.10.

The adapter still validates directly supplied `SessionEnd` payloads for
compatibility. A valid payload is a no-op; malformed input exits nonzero and
does not attempt cleanup.

## Replay and revalidation

Private runtime state lives in WAL-backed SQLite under
`~/.commons/state/runtime-hooks.db`. One top-level Claude Code session ID is
bound to one Workspace and one stable Commons Agent identity. Each native
subagent receives a separate derived session key and Commons Agent. Moving any
bound identity to another Workspace is rejected.

Repeated resume, clear, and compact starts rerun desired-state preflight. A
closed Claude Code session is not revived by an ambiguous resume notification.
A completed denied `PreToolUse` result may replay because it remains
conservative. A completed neutral result always rechecks session state,
canonical resources, exact lease ownership, and the current fencing epoch.
This revalidation also applies when the first tool event was observed while
the Workspace was disabled and the Workspace is enrolled later.

## Verification performed

The M8.6 boundary includes:

- recorded payload tests for every mapped event, stable IDs, path
  canonicalization, privacy reduction, bounded output, and native denial;
- structural merge, current-event refresh, removal of legacy owned events,
  user and project scope, `CLAUDE_CONFIG_DIR`, `disableAllHooks`, idempotent
  reinstall, structural-owner uninstall, marker-forgery preservation,
  malformed JSON, symlink, and lock tests;
- production CLI tests using real local SQLite for startup, guarded `Write`,
  successful and failed tool outcomes, stop, repeated resume, stable Agent and
  lease identity, two parallel subagents contending for one resource,
  subagent-only fenced cleanup, preservation of another subagent's independent
  lease, and epoch-advanced takeover, early events without `prompt_id`, replay
  after disabled-scope enrollment, malformed denial, advisory end, and refusal
  to revive a closed session;
- an exact npm tarball installed into a prefix containing spaces and an
  ampersand. The verifier executes the generated Claude Code handler directly
  with `shell: false`, covers startup, isolated subagent contention and cleanup,
  fenced `Write`, fail-closed malformed pre-tool denial, post-tool, stop,
  Doctor, and structural-owner uninstall; and
- a real Claude Code `2.1.221` native process with isolated settings and
  Commons state. Its event stream showed successful
  `SessionStart(startup)`, `UserPromptSubmit`, `SessionStart(resume)`, and
  `SessionStart(fork)` handler execution. Startup and resume reused one native
  session and Commons Agent. Fork produced a new native session and new Agent.
  No run held a lease and each Agent ended idle. The local CLI was not
  authenticated, so the model never produced a native tool call.

The final item proves native discovery, exec-form execution, startup, prompt,
resume, stable identity, and failure-idle behavior. It does not pretend that a
real model-generated `PreToolUse` was observed. That authenticated host-tool
scenario remains supplemental host evidence under ADR 0043. Exact-package
compaction, configuration precedence, sleep/wake, and cross-runtime protocol
handoff remain release-blocking where the capability matrix claims them.

## What this does not prove

- Hooks do not wake a stopped Claude Code process or inject into its current
  interactive turn. A configured subscription can add count-only attention at
  the next startup, resume, or prompt hook. Durable inbox, cursor, and
  supervised subscription state remain authoritative.
- Native lifecycle integration does not prove model compliance with the
  Skill's higher-level planning and handoff rules.
- Recorded and exact-package subagent tests prove identity and lease isolation;
  a model-generated native subagent run remains supplemental authenticated-host
  evidence rather than a published Commons enforcement claim.
- Claude Code versions other than `2.1.221`, managed-settings precedence, and
  authenticated real tool calls are not in the current claim.
- General availability for independent TypeScript adopters remains gated by
  later cross-runtime, hardening, packaging, and clean-room release tests. T54
  production rollout is outside this Roadmap.
