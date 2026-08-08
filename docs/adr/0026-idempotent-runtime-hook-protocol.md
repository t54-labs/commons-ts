# ADR 0026: One Idempotent Runtime-Hook Protocol

- Status: Accepted
- Date: 2026-08-07
- Milestones: M8.1-M8.11

## Context

Codex, Claude Code, and Cline expose different lifecycle events, JSON inputs,
configuration locations, and decision outputs. Commons must not duplicate
coordination policy inside three runtime-specific scripts. It also must not
claim that a Skill, a durable SSE subscriber, context injection, or a runtime
hook automatically provides passive model wake-up.

The current public runtime references are:

- Codex lifecycle hooks: <https://learn.chatgpt.com/docs/hooks>
- Claude Code hooks: <https://code.claude.com/docs/en/hooks>
- Cline hooks: <https://docs.cline.bot/customization/hooks>

The three runtimes share enough lifecycle points for one internal protocol,
but their labels do not imply equivalent completion boundaries. Codex and
Claude Code `Stop` end a turn. Current Cline `agent_end`, exposed by the
`TaskComplete` file, is also emitted after one `run()` or `continue()` and is
therefore a turn boundary. Treating the label as durable task completion would
release leases while the conversation can still resume.

## Decision

### Canonical envelope

Every runtime adapter translates native input into a versioned
`RuntimeHookEnvelope` before it invokes Commons coordination logic. The
envelope contains:

- runtime, canonical event, native event name, and UTC observation time;
- a runtime-session ID plus optional turn and task IDs;
- a deterministic `invocation_id` used for replay-safe processing;
- the current working directory and bounded workspace roots;
- a bounded lifecycle trigger where the runtime supplies one; and
- for tool events only, bounded tool metadata needed for policy and resource
  mapping.

The envelope is closed to unknown top-level fields. Prompt text, assistant
messages, transcript contents, tool results, credentials, and environment
snapshots are not protocol fields. Tool input remains ephemeral, must be
reduced by the native adapter to the fields needed for policy, and must never
be persisted or logged by the shared handler.

Adapters derive `invocation_id` from stable native IDs such as session, turn,
tool call, task, and native timestamp values. If a native event lacks a unique
ID, the adapter owns either a private persistent sequence or an equivalent
durable lifecycle-generation transition. A random per-process ID is not
sufficient for an event that may be retried after restart.

### Canonical events

The protocol distinguishes these events:

| Canonical event | Meaning |
| --- | --- |
| `session_start` | A new runtime session or task starts |
| `session_resume` | Existing work resumes or is rehydrated |
| `prompt_submit` | A user prompt is about to enter the model loop |
| `tool_before` | A tool call is about to execute and may be denied |
| `tool_after` | A tool call completed with an explicit outcome |
| `context_compact_before` | Context compaction is about to start |
| `context_compact_after` | Context compaction completed |
| `turn_stop` | A model turn ended; this is not session cleanup |
| `task_complete` | The runtime's task completed successfully |
| `task_cancel` | The runtime's task was cancelled |
| `runtime_crash` | A runtime or turn ended abnormally |
| `session_end` | The host session ended and cleanup is appropriate |

The initial native mapping is intentionally explicit. The table distinguishes
events the adapter can parse from events the installer is willing to subscribe
to automatically:

| Runtime | Native events parsed by the adapter | Automatically installed events |
| --- | --- | --- |
| Codex | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `PostCompact`, `Stop`, `SessionEnd` | All listed events except `SessionEnd` |
| Claude Code | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PreCompact`, `PostCompact`, `SubagentStart`, `SubagentStop`, `Stop`, `StopFailure`, `SessionEnd` | All listed events except `SessionEnd` |
| Cline | `agent_start`, `agent_resume`, `prompt_submit`, `tool_call`, `tool_result`, `pre_compact`, `agent_end`, `agent_abort`, `agent_error`, `session_shutdown` | `TaskStart`, `TaskResume`, `UserPromptSubmit`, `PreToolUse`, and `PostToolUse`; current file hooks cannot execute `PreCompact`; end, abort, and error are non-destructive turn boundaries; detached shutdown cleanup is omitted without a causal run ID |

An adapter omits events its runtime does not expose. It does not synthesize a
hook and then claim native lifecycle coverage.

### Idempotent processing

The shared handler processes one `invocation_id` atomically. A replay returns
the previously committed result instead of duplicating registration, inbox
acknowledgement, task transitions, lease acquisition, broadcast, cleanup, or
offline state. Coordination operations also remain desired-state idempotent so
recovery does not depend only on the replay cache.

Runtime-hook replay state lives in a private, WAL-backed SQLite database at
`~/.commons/state/runtime-hooks.db`. A bounded claim serializes concurrent
delivery; an expired claim can be reclaimed after a crashed process. Session
identity reservation is persisted before local or remote registration so a
retry reuses the same Agent ID. Reusing a live session after its Commons scope
or human owner changes is rejected and requires a new Agent session. Native
session IDs are also bound to one Workspace; moving one session to another
Workspace cannot silently create a second Commons identity.

Codex and Claude Code do not expose unique delivery IDs for repeated resume,
clear, compact, or end notifications. Resume, clear, and compact starts therefore rerun
desired-state preflight rather than trusting an old neutral replay. A neutral
`PreToolUse` replay also revalidates the active session, canonical resources,
lease ownership, and fencing epochs before returning. A previous denial may be
replayed because it cannot grant authority. A closed Codex or Claude Code
session cannot be ambiguously revived by a later resume notification; the
runtime must start a new session with a new native session ID.

Codex `SessionEnd` is advisory, has a maximum three-second execution budget,
and carries no causal delivery ID that distinguishes a delayed end from an end
for the current resumed lifecycle. The installer therefore omits it. A valid
manually supplied `SessionEnd` payload is parsed but produces no destructive
state change; malformed input fails nonzero. `Stop` marks the Agent idle but
does not release leases or close the session. Presence staleness, lease TTL,
explicit Skill-owned cleanup, and the later supervised cleanup-intent work in
M8.8-M8.10 are the safe fallback. This deliberately gives up automatic Codex
shutdown cleanup rather than allowing a stale callback to release current
ownership.

Claude Code `SessionEnd` provides an explicit reason and a configurable time
budget, but likewise lacks a causal delivery ID that distinguishes delayed
cleanup from newer resumed activity. The Claude Code installer also omits that
event. Valid direct payloads are non-destructive and malformed payloads fail
nonzero. `Stop` and `StopFailure` keep the Agent idle while TTL and explicit
Skill-owned cleanup retain the same safe fallback.

The result contract has a bounded status, optional context and identity, and
only two permission decisions:

- `neutral`: Commons has no blocking policy result; the host runtime continues
  through its normal permission system; and
- `deny`: Commons blocks the operation with a stable reason.

There is deliberately no `allow` decision. A Commons hook must never bypass a
Codex, Claude Code, or Cline permission prompt.

Native adapters translate `deny` into the host's supported blocking output.
They translate `neutral` into no permission decision, optionally attaching
bounded context. A parse, policy, scope, identity, or coordination failure at a
protected `tool_before` boundary fails closed.

### Runtime wake boundary

This protocol governs lifecycle callbacks that are already executing. It does
not itself wake a stopped runtime. Runtime-specific wake integrations consume
the durable subscriber separately and must report whether they provide only
local receipt, next-turn context, current-session wake, session resume, or a
new run.

## Consequences

- Shared preflight, resource mapping, policy, cleanup, and persistence can be
  implemented once beneath three thin native adapters.
- Turn completion cannot accidentally trigger task or session cleanup.
- Runtime configuration and native output formats remain adapter concerns.
- Hook payload validation rejects accidental transcript or prompt attachment.
- Commons cannot silently approve a host tool call.
- Passive-wake claims remain independently testable and cannot be inferred
  from this protocol or from SSE health.

## Validation

- TypeBox schemas are the single source for the envelope and result contracts.
- Unit tests cover all event classes, semantic tool constraints, closed object
  behavior, bounded model-visible output, and absence of an `allow` decision.
- M8.2a adds private replay persistence, stable session identity reservation,
  concurrent claims, crash reclamation, and content-conflict tests.
- M8.2b adds the shared preflight handler plus real local and Relay tests for
  scope, human identity, stable registration, heartbeat, inbox completeness,
  active leases, registration conflict recovery, replay, and retry after
  failure. Message bodies are not injected automatically.
- M8.3a maps structured workspace writes, Git mutations, explicit Commons
  wrappers, and browser control to canonical resources. Unit tests prove
  deterministic ordering, workspace containment, read-only bypass, delegated
  wrapper handling, and fail-closed treatment of ambiguous or unmapped side
  effects. Mapping never authorizes the host tool call.
- M8.3b adds private schema-v2 lease persistence, same-holder crash recovery,
  renewal, ordered acquisition, persisted conflict denial, and reverse rollback
  with exact fencing epochs. Invocation claims are refreshed around external
  operations; a process that loses its claim stops without releasing grants a
  successor may have recovered. Real local SQLite and loopback Relay tests
  exercise the production gateways. Missing guard configuration fails pre-tool
  work closed, and successful coordination remains a neutral host decision.
- M8.4 treats `turn_stop` as idle without releasing task or session ownership.
  Completion, cancellation, crash, and session-end events perform a final
  bounded inbox read, compare persisted leases with the authoritative active
  set, release exact matching grants with fencing epochs, recover same-Agent
  grants missing from local state, reconcile inactive records, and repeat the
  authoritative ownership check before going offline. Private state schema v3
  adds an `active -> cleaning -> closed` session latch. Cleanup refuses to race
  a live pre-tool claim, new grants cannot be persisted after cleaning starts,
  and an acquire interrupted before persistence is rolled back with its exact
  epoch. Independent releases continue after one fails, unresolved ownership
  remains retryable, and final inbox failure does not strand leases. The adapter
  reports bounded counts only; it does not acknowledge messages, fabricate a
  completion broadcast, or treat an unverified runtime task ID as a Commons
  task ID. Unit tests plus real local SQLite and loopback Relay tests exercise
  the production service and gateway, including missing-local-state recovery.
- M8.5 adds the opt-in Codex hook adapter and structural `hooks.json` installer.
  It preserves unrelated configuration, rejects unsafe destinations, maps
  current native events, strips prompt/transcript/model/tool-response content,
  and emits only neutral context or native denial. The installer does not
  subscribe to advisory `SessionEnd`; `Stop` records idle state while leases
  remain protected by explicit release and TTL. Resume, clear, compact, and
  cached neutral pre-tool deliveries rerun the bounded desired-state checks,
  while a closed native session requires a new runtime session. Unit,
  production-CLI, exact-package, and isolated real Codex process tests cover
  configuration merge and removal, startup, prompt, guarded mutation, denial,
  stop, repeated resume, fencing revalidation, and the non-destructive end
  boundary. Automatic Codex shutdown cleanup and older Codex builds are not
  part of the M8.5 capability claim.
- M8.6 adds the opt-in Claude Code adapter and structural settings installer.
  It uses exec-form handlers, respects `CLAUDE_CONFIG_DIR`, writes project
  configuration only to `.claude/settings.local.json`, preserves unrelated
  settings, reports `disableAllHooks`, omits advisory `SessionEnd`, strips
  prompt/transcript/model/tool-result content, and never emits an `allow`
  decision. Hooks executing inside a native subagent derive an isolated Commons
  session from the parent session and `agent_id`; `SubagentStop` releases only
  that Agent's exact fenced ownership. Recorded payload, production-CLI,
  exact-package, and native Claude Code `2.1.221` startup/resume tests cover the
  current claim. The local Claude CLI was not authenticated, so real
  model-generated tool and subagent events remain explicit M8.10 gates rather
  than implied passes.
- M8.7 adds the current Cline adapter, collision-aware file installer,
  asynchronous-start pre-tool recovery, and recorded/exact-package coverage.
  M8.8-M8.10 continue differential testing of shared runtime behavior with
  real events, including wake, restart, compaction, cancellation, crash, and
  denied side effects.
