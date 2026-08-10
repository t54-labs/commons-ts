# Commons TypeScript

This repository is an independent TypeScript implementation of
[Commons](https://github.com/t54-labs/agent-commons), a coordination control
plane for coding Agents that share repositories, environments, databases, and
other side-effecting resources.

The implementation is behavior-first. It preserves the existing CLI, Skill,
Relay, SQLite, filesystem, Console, lease-fencing, messaging, audit, and
runtime integration contracts while shipping a Python-free runtime for teams
that prefer TypeScript. It does not replace or retire T54's Python production
service.

## Current status

The repository is in active prerelease implementation. It is not yet a
general-availability npm release. Use the exact release-candidate gates before
deploying it as a team's self-hosted coordination service.

The completed vertical slices currently include:

- Node 24/npm workspace, configuration, identity, scope, SQLite, and local
  Agent foundations;
- Relay Agent identity, durable messaging, generation-bound SSE subscriptions
  that detect restored or divergent history before reconciliation, and atomic
  fenced leases;
- local task, versioned-plan, direct-message, broadcast, reply, per-Agent ACK,
  frozen audience, cursor-paginated inbox, receipt summary, archive lookup, and
  context publish/request/show lifecycles plus artifact attach/list/show with
  redaction and path containment, resource aliases, and fenced lease acquire/
  conflict/renew/release/force-release, hash-chain audit query/verification,
  and deterministic task/resource Markdown export through the CLI, SQLite,
  and filesystem Board, plus restart-safe outbox/cursor reconciliation and
  local watch application APIs, with the complete local golden path and
  negative policy matrix passing;
- remote CLI commands for configuration/status, Agents, messages/inbox, and
  lease acquire/list/renew/release plus optimistic task create/update/list/show;
- local `init`, `up`, `status`, continuous and one-shot `watch`, Board
  path/sync, and `commonsd` foreground/background lifecycle commands, with
  stale-PID, signal, occupied-port, and Python/TypeScript process-interoperability
  coverage; and
- scope-aware local and Relay guarded `run`, deploy, database, Git,
  browser-profile, and server wrappers with fenced lease acquisition,
  automatic renewal, bounded ownership reconciliation, process-group
  termination escalation, denial-before-launch, and deterministic cleanup;
  children receive stable fencing metadata, local execution records redacted
  operation audit, and remote execution records shared lease evidence plus a
  command-free durable outcome message; unknown and disabled scopes fail
  closed; and
- read-only diagnostics, one canonical Codex/Claude Code/Cline Skill package,
  explicit runtime identity with conservative `custom` fallback, six built-in
  local E2E scenarios, and a private runtime prepare/verify handshake whose
  manifests interoperate with the frozen Python 0.4 CLI; and
- real Python 0.4/TypeScript process compatibility tests for both shared local
  state and every implemented client/Relay pairing; and
- persisted remote subscription targets with supervised `commonsd` workers,
  exact event journals, reconciliation snapshots, legacy-daemon replacement,
  and Relay restart, machine suspend/resume, and daemon restart recovery.
- an opt-in native Codex lifecycle adapter that preserves unrelated hooks,
  binds one stable Agent identity to each session, performs fail-closed
  pre-tool fencing, refreshes repeated resume/compact events, keeps `Stop`
  non-destructive, and has been exercised through a real current Codex process.
- an opt-in Claude Code lifecycle adapter that uses shell-free exec handlers,
  respects `CLAUDE_CONFIG_DIR`, preserves unrelated settings, reports disabled
  hooks honestly, reuses one Agent through native startup/resume, isolates every
  native subagent as a separate fenced holder, and exercises coordination and
  subagent conflict cleanup through the exact installed npm package.
- an opt-in Cline lifecycle adapter that uses collision-safe file hooks,
  closes detached-startup races with idempotent blocking pre-tool preflight,
  isolates parallel native Agents, preserves unrelated hook extensions, and
  executes the generated handler through the exact installed npm package.
- durable default next-turn attention for configured subscriptions across
  Codex, Claude Code, and Cline: the next native startup, resume, or prompt hook
  receives a count-only notice while Relay content stays unread and requires
  explicit authenticated inspection.
- an exact npm-tarball recovery matrix on macOS and Linux that starts a real
  Relay, three real supervised daemons, and ten real SQLite databases; it
  proves direct cross-runtime handoff, suspend/resume, daemon and Relay crash
  recovery, stale-cursor replay deduplication, durable next-turn attention,
  lease conflict/renewal, fenced release, and post-release takeover.
- an explicit authenticated Codex release gate that installs the exact npm
  tarball, runs a real model-generated protected file edit, verifies native
  hook events and fencing state, and removes its credential copy and all
  temporary state. It is excluded from ordinary CI and does not claim native
  hook trust; and
- a production-grade Console backed by the TypeScript Relay, deterministic
  Phaser village asset and geometry pipelines, a pinned Remotion product film,
  and a recording-safe six-Agent demo whose deploy, database, and branch
  handoff stories pass against both real TypeScript and frozen Python Relays.
- TypeScript publication gates that parse CommonMark and embedded HTML,
  compare the current tree and live remote-complete Git history for private
  material, and build and inspect a byte-reproducible exact npm tarball with
  source, provenance, and extracted-image policy checks.
- one canonical npm developer surface plus a TypeScript bootstrap that confines
  the frozen Python 0.4 oracle to explicit compatibility CI and verifies its
  archive, installed version, source count, and package digest.
- production-shaped performance budgets covering 21-sample CLI/Python
  comparisons, a 500-Agent Relay database, large Console queries, 24-way SSE
  and HTTP bursts, event-loop fairness, memory, SQLite size, and a digest-pinned
  non-root image built from the exact npm tarball.
- a deterministic restart and fault soak covering graceful and crashed Relay
  and subscriber restarts, broken SSE connections, multi-process SQLite
  contention, backward and forward clock changes, and process suspend/resume,
  with exact durable high-water marks and zero message loss.

Current-session prompt injection, authenticated Claude Code/Cline host-tool
scenarios, native Codex hook trust, causal Cline terminal cleanup, M10.9-M10.10
hardening, M11 distribution gates, and independent adopter acceptance remain
open.
The recovery matrix drives the exact native hook protocols; only the separate
opt-in Codex gate launches an authenticated model host.

- [Rewrite roadmap](docs/ROADMAP.md)
- [Runtime stack research](docs/research/typescript-runtime-stack.md)
- [Local application test boundary](docs/testing/local-application.md)
- [Built-in E2E and runtime smoke boundary](docs/testing/built-in-e2e.md)
- [CLI command manifest](docs/testing/cli-command-manifest.md)
- [Package install lifecycle](docs/testing/package-install-lifecycle.md)
- [Remote subscription supervision](docs/testing/remote-subscription-supervision.md)
- [Daemon readiness and privacy](docs/testing/daemon-readiness-privacy.md)
- [Relay operational observability](docs/testing/relay-operational-observability.md)
- [Console Relay E2E](docs/testing/console-relay-e2e.md)
- [Village asset parity](docs/testing/village-asset-parity.md)
- [Remotion video parity](docs/testing/remotion-video-parity.md)
- [Multi-Agent demo matrix](docs/testing/multi-agent-demo-matrix.md)
- [Runtime side-effect guard](docs/testing/runtime-side-effect-guard.md)
- [Runtime lifecycle cleanup](docs/testing/runtime-lifecycle-cleanup.md)
- [Codex lifecycle hook boundary](docs/testing/runtime-codex-hooks.md)
- [Claude Code lifecycle hook boundary](docs/testing/runtime-claude-hooks.md)
- [Cline lifecycle hook boundary](docs/testing/runtime-cline-hooks.md)
- [Cross-runtime recovery matrix](docs/testing/runtime-recovery-matrix.md)
- [Runtime capability matrix](docs/testing/runtime-capability-matrix.md)
- [Release artifact verification](docs/testing/release-artifact-verification.md)
- [Developer command surface](docs/development/commands.md)
- [Frozen Python oracle boundary](docs/testing/python-oracle-boundary.md)
- [Frozen Python test parity](docs/testing/python-test-parity.md)
- [M10 structured-input fuzzing](docs/testing/m10-fuzzing.md)
- [M10 lease linearizability stress](docs/testing/m10-lease-linearizability.md)
- [M10 inbox and stream durability](docs/testing/m10-inbox-stream-durability.md)
- [M10 performance budgets](docs/testing/m10-performance.md)
- [M10 restart and fault soak](docs/testing/m10-soak.md)
- [Relay container](docs/deployment/relay-container.md)

## Non-negotiable outcomes

- All product code, product tests, examples, asset tools, and release checks are
  implemented in TypeScript; the frozen Python oracle is isolated test
  infrastructure only.
- New teams can install, self-host, operate, and recover Commons without Python
  or a source checkout.
- Teams that choose the TypeScript implementation may import compatible
  Commons state without rejoining projects or losing messages, tasks, leases,
  or audit history. This is an optional adopter capability, not a T54
  production migration plan.
- Declared Python and TypeScript clients and Relays remain interoperable; this
  is a compatibility promise, not a Python retirement plan.
- Real-time delivery remains an optimization over a durable inbox and cursor;
  restart, sleep, reconnect, and missed-event recovery remain correct.
- The final repository contains no Python source files.

See the roadmap for requirements, test boundaries, milestones, individual
subtasks, release gates, clean-room adoption, and rollback criteria.
