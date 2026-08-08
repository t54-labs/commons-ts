# ADR 0027: Runtime wake capability boundary

## Status

Accepted on 2026-08-07.

## Context

The supervised Relay subscriber can receive and persist an event while every
Agent runtime is stopped. That proves transport receipt and a durable local
queue. It does not prove that a model loop observed the event, that an existing
interactive session accepted a prompt, or that Commons can safely start a new
paid model run.

Codex, Claude Code, and Cline expose different process and session surfaces.
Treating all three as a generic `wake()` API would hide unsafe transcript
concurrency, host permission differences, and unsupported prompt injection.

## Decision

1. Report six capabilities independently:
   `transport_receipt`, `durable_queue`, `next_turn_context`,
   `current_session_wake`, `session_resume`, and `new_run`.
2. The default is always `next_turn`. Receipt and reconciliation may queue
   attention, but Commons does not start a model run unless the operator has
   explicitly enabled that target.
3. A configured `next_turn` target is consumed only at that Agent's next native
   startup, resume, or prompt-submit hook. Matching includes Relay, Project,
   Agent, runtime, and canonical Workspace. The hook injects a deduplicated
   count only, commits its replayable result before settling the durable claim,
   never injects message content or identifiers, and never acknowledges the
   Relay inbox. Native resume/clear/compact callbacks may rerun current
   coordination checks. They claim newly pending work first and use recent
   count-only metadata only as a bounded retry fallback while the Relay still
   reports unread work. The metadata lives outside the closed V1 result JSON so
   older binaries can ignore it. Multiple matching targets settle atomically
   in one SQLite transaction.
4. No current runtime exposes a supported way for an unrelated Commons process
   to inject a prompt into an arbitrary interactive Codex App, Claude Code TTY,
   or ordinary Cline CLI process. `current_session_wake` is therefore false.
5. Codex 0.135.0 supports a deterministic, non-interactive new run and resume
   by UUID through `codex exec`. Resume is allowed only after Commons obtains a
   session-ID single-writer lock and confirms that it does not own a live
   process for the same session. It must not use `--last`.
6. Claude Code 2.1.226 supports a non-interactive new run and resume by explicit
   session ID through `claude --print`. Resume is allowed only with the same
   single-writer rule. Concurrent resume processes can interleave transcript
   writes and are not a wake mechanism.
7. Cline CLI 3.0.51 does not expose a non-interactive resume-with-prompt command.
   `cline --id` forces the interactive TUI and discards a positional prompt.
   Cline therefore receives durable context at its next lifecycle boundary, or
   Commons may start a separate new run after explicit opt-in. Commons does not
   emulate resume with a PTY or duplicate session writer.
8. Cline SDK/Hub, ACP, and connector-owned sessions can accept external input
   when the embedding adapter owns that surface. Those are future negotiated
   capabilities and do not change the ordinary Cline CLI declaration.
9. A generated model-run invocation uses an argv array with `shell: false`, a
   bounded timeout, and a fixed prompt that contains no Relay message body.
   Identifiers and instructions are written through stdin where the runtime
   supports it. Cline 3.0.51 requires a harmless positional prompt even when
   stdin is piped, so only the constant `Commons coordination update` appears
   in its process arguments.
10. New Codex runs use the read-only sandbox. Claude runs use `dontAsk` so an
   unattended process rejects operations that require an interactive approval.
   Cline runs start in Plan mode with global auto-approval disabled. Commons
   never enables bypass, YOLO, or dangerous permission flags.
11. A model process starting successfully is not equivalent to consuming the
    update. Adapters must parse the runtime's structured output and distinguish
    process start, prompt receipt, successful completion, model/API failure,
    timeout, and cancellation.

The initial capability matrix is:

| Runtime | Durable queue | Next turn | Current session | Resume idle session | New run |
| --- | --- | --- | --- | --- | --- |
| Codex 0.135.0 | Yes | Yes | No | Yes, locked | Yes, opt-in |
| Claude Code 2.1.226 | Yes | Yes | No | Yes, locked | Yes, opt-in |
| Cline CLI 3.0.51 | Yes | Yes | No | No | Yes, opt-in |

## Consequences

- Product copy can say that Commons works with all three runtimes without
  implying that all three have identical passive-wake behavior.
- Sleep, Relay restart, and subscriber restart do not lose attention requests;
  an Agent that cannot be resumed still receives them at its next turn.
- Optional model wake can incur cost and create a new session, so it remains a
  separately configured operator decision.
- Session lock ownership, process supervision, output parsing, retry policy,
  and durable notification state remain required before enabling resume.
- A future runtime version may add an attach/send surface. Commons must probe
  and version-gate it rather than silently widening this matrix.

## Validation

- `runtime-wake.test.ts` validates the machine-readable matrix, bounded
  invocation construction, stdin handling, unsafe identifier rejection,
  explicit opt-in metadata, and Cline resume rejection.
- `runtime-next-turn.test.ts`, `runtime-preflight.test.ts`, and
  `cli-runtime-next-turn.test.ts` validate durable claim/retry/replay ordering
  and drive the production Codex, Claude Code, and Cline hook commands against
  a real Relay and SQLite queue. The native output contains only the count-only
  notice and leaves the Relay message unacknowledged.
- The exact Codex 0.135.0 argv was parsed by an isolated unauthenticated
  `codex exec` process and reached `thread.started` before an expected 401.
- The exact Claude Code 2.1.226 new and resume argv were parsed by the official
  isolated native package and returned structured unauthenticated results.
- The exact Cline 3.0.51 new-run argv plus piped context reached its runtime
  hook events before an expected unauthenticated provider error. Its source
  confirms that `--id` is interactive-only.

Primary upstream references:

- <https://learn.chatgpt.com/docs/non-interactive-mode>
- <https://code.claude.com/docs/en/cli-usage>
- <https://code.claude.com/docs/en/sessions>
- <https://docs.cline.bot/cli/cli-reference>
- <https://docs.cline.bot/sdk/architecture/hub-spoke>
