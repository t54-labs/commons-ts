# Module ownership

Ownership identifies the expertise required to review a change. It does not
reserve code for a person or employer. Contributors may work anywhere, while
maintainers ensure that each affected boundary receives appropriate review.

## Ownership areas

| Area | Paths | Review responsibility |
| --- | --- | --- |
| Protocol and core domain | `packages/agent-commons/src/contracts`, `core`, `client` | Public schemas, canonical IDs, state machines, compatibility, error semantics |
| Configuration and identity | `packages/agent-commons/src/config` | Scope, human and Agent identity, credentials, private file handling |
| Storage and local coordination | `packages/agent-commons/src/storage`, `local`, `board` | SQLite transactions, filesystem safety, backups, audit integrity, local interoperability |
| Relay | `packages/agent-commons/src/relay` | Authentication, project isolation, messaging, tasks, leases, SSE, fairness, observability |
| Daemon and process control | `packages/agent-commons/src/daemon`, `process` | Lifecycle, PID and control files, signals, child groups, timeouts, recovery |
| Runtime integrations | `packages/agent-commons/src/runtime`, `runtime-adapters`, `packages/agent-commons/skill` | Codex, Claude Code, Cline hooks, installer ownership, wake delivery, side-effect guards |
| CLI and diagnostics | `packages/agent-commons/src/cli`, `diagnostics` | Command compatibility, JSON and human output, redaction, actionable errors |
| Console | `apps/console` | Relay contracts, authentication, accessibility, responsive UI, Phaser scene and browser tests |
| Product media | `apps/video` | Remotion script and render determinism, factual product claims, licensed assets |
| Demonstrations | `examples` | Recording safety, deterministic fixtures, no external side effects by default |
| Repository and release tooling | `tools/repository`, root scripts, package metadata | Public-tree safety, exact package policy, provenance validation, reproducibility |
| Self-hosting | `deploy`, `docs/deployment` | Non-root containers, `/data` persistence, secrets, health, graceful stop, backup and restore |
| Compatibility evidence | `compatibility`, `docs/testing`, test runners | Frozen-oracle integrity, cross-runtime matrices, evidence provenance, platform truthfulness |
| Governance and contributor docs | Root governance files, `docs/development` | Contribution policy, support and security boundaries, ADR and release process |

Tests normally share ownership with the product boundary they exercise. A
test-runner or repository-tool change also requires review from the evidence or
release-tooling area because it can change what a gate proves.

## Required cross-boundary review

Ask for more than one ownership area when a change crosses trust boundaries.
Examples include:

- a CLI flag that changes a Relay schema: CLI, protocol, and Relay;
- a runtime hook that acquires a lease: runtime integrations, Relay or local
  coordination, and process control;
- a storage change used by both Python and TypeScript processes: storage,
  protocol, and compatibility evidence;
- Console authentication or streaming: Console, Relay, and security review;
- package contents or container assembly: repository tooling, self-hosting,
  and security review; and
- a gate threshold or skip rule: affected product area plus compatibility or
  release evidence.

Security-sensitive changes need an uninvolved security-minded reviewer even
when they fit within one module. Durable storage, public protocol, and runtime
hook changes normally require an ADR.

## Ownership changes

Maintainers update this document when modules move or a new review domain
appears. Changes should describe responsibilities and evidence, not assign a
directory permanently to an individual. Reviewer and maintainer roles follow
[GOVERNANCE.md](../../GOVERNANCE.md).
