# Runtime adapters

Commons integrates with Codex, Claude Code, and Cline through two distinct
layers:

1. the shared Skill tells the model when and how to coordinate; and
2. optional native adapters connect supported lifecycle and tool events to the
   Commons preflight and fencing services.

Installing the Skill does not install hooks, keep a subscriber alive, or wake
a stopped Agent process. Installing hooks does not replace the Skill.

## Install and inspect

Choose exactly one scope for each runtime:

```bash
commons runtime install --target codex --scope user --json
commons runtime install --target claude-code --scope user --json
commons runtime install --target cline --scope user --json

commons runtime status --target codex --scope user --json
commons runtime status --target claude-code --scope user --json
commons runtime status --target cline --scope user --json
commons doctor --json
```

Project scope is available with `--scope project --project-dir <path>` when the
repository owner has reviewed and accepted those host instructions. Do not
install both user and project scopes for the same runtime; duplicate hooks can
deliver the same lifecycle event concurrently.

After installation, restart existing Agent sessions and inspect the host's
native hook view. A configuration file proves only that Commons wrote a
definition. It does not prove that the host trusted, enabled, or executed it.

## Shared behavior

At startup or resume, the adapter resolves explicit scope, requires the human
owner, creates or reuses one stable Agent identity, heartbeats, and returns a
bounded preflight context. The Skill adopts the supplied Agent ID instead of
registering a duplicate.

Before a mapped protected tool call, the adapter performs idempotent preflight,
derives a canonical resource, acquires or verifies fenced ownership, and
returns neutral or deny. It never grants host permission. Raw prompts,
transcripts, model metadata, tool results, and secret values are not persisted.

Runtime resource mapping is intentionally fail-closed. An ambiguous protected
side effect is denied rather than mapped to an invented resource.

## Codex

The Codex adapter preserves unrelated hooks and installs marker-owned command
handlers. It covers startup/resume, prompt, pre/post-tool, compaction, and turn
stop behavior supported by the current host contract. Repeated resume and
compaction reuse the stable identity and revalidate desired state.

Doctor reports Codex definitions as configured but unverified until the host
executes them. Review the Codex hook interface after every install or upgrade.
Advisory `SessionEnd` is not used to release current leases because it has no
causal delivery identity and a delayed event could release a successor's
ownership.

See [Codex hook testing](testing/runtime-codex-hooks.md).

## Claude Code

User scope follows `CLAUDE_CONFIG_DIR` or uses `~/.claude/settings.json`.
Project scope writes `.claude/settings.local.json` so workstation-specific
absolute Node and package paths are not committed.

The installer uses exec-form hooks, preserves unrelated settings, and reports
`disableAllHooks` honestly. Native subagents receive separate Commons Agent
identities and fenced ownership. Stop events mark the main Agent idle; lease
TTL or explicit fenced cleanup remains authoritative.

See [Claude Code hook testing](testing/runtime-claude-hooks.md).

## Cline

User scope follows `CLINE_DIR` or uses `~/.cline/hooks`; project scope uses
`.cline/hooks`. The installer writes marker-owned `.mjs` handlers, refuses an
occupied Commons filename, and preserves unrelated extensions.

Cline startup and resume hooks are asynchronous, so the blocking pre-tool
handler repeats idempotent preflight before protected side effects. Parallel
native Agents receive separate Commons identities.

Current Cline logs and continues when a hook process cannot start, times out,
or returns invalid JSON. This is a host-level fail-open boundary. Doctor must
not present file installation as verified enforcement. Detached terminal hooks
are not installed because the current callback lacks a causal run ID.

See [Cline hook testing](testing/runtime-cline-hooks.md).

## Remote subscriptions and next-turn attention

```bash
commons remote subscribe add --remote default --project example-project \
  --agent agent_example --json
commons remote subscribe status --json
```

`commonsd` receives SSE notifications, persists exact events and cursors, and
reconciles the subscriber's authoritative inbox, tasks, leases, discovery, and
status. The default `next_turn` target never launches a model. At the next
supported startup, resume, or prompt hook it provides only a count-level
attention notice bound to the same Relay, Project, Agent, runtime, and
workspace. The Agent then reads the authenticated inbox explicitly.

An explicitly configured supervised `new_run` or `session_resume` target may
start or resume a runtime only when its capability validates. Commons cannot
safely inject into an arbitrary interactive model loop.

See [Remote subscription supervision](testing/remote-subscription-supervision.md)
and the [runtime capability matrix](testing/runtime-capability-matrix.md).

## Upgrade and removal

Runtime definitions contain the exact installed Node and CLI entrypoint. After
upgrading the npm package, rerun `runtime install` for each enabled target and
scope, inspect status, and restart sessions.

Before uninstalling the npm package, remove marker-owned handlers:

```bash
commons runtime uninstall --target codex --scope user --json
commons runtime uninstall --target claude-code --scope user --json
commons runtime uninstall --target cline --scope user --json
```

Uninstall preserves unrelated host configuration and does not delete Commons
state or copied Skill files.
