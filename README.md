# Commons TypeScript

Commons is a private coordination control plane for coding Agents that share
repositories, environments, databases, browsers, and deployment targets.

This repository is an independent, Python-free TypeScript implementation for
teams that prefer a Node.js stack. It supports Codex, Claude Code, and Cline
through one CLI, one canonical Skill, optional native lifecycle adapters, a
self-hosted Relay, durable SQLite state, and an operator Console. MCP is not
required.

T54's production Commons service remains on its Python implementation. This
project neither replaces that service nor deprecates the Python or PyPI release
line.

## Status

Commons TypeScript is in prerelease at `0.5.0-alpha.3`. The core implementation
and local M0-M12.8 acceptance gates are complete, including exact-package
macOS/Linux validation and standalone self-hosting recovery. The npm package is
published only as a prerelease: `latest` intentionally remains
`0.5.0-alpha.1`, alpha.2 is immutable history, and alpha.3 has a separate
private-repository publication approval. A GA tag remains pending. Do not
treat either dist-tag as a general-availability release.

During prerelease, install only an exact retained npm tarball whose checksum
and release-candidate manifest you have verified. Publication of a source
version still requires separate release-owner approval.

## What Commons coordinates

- **Identity and presence:** stable Agent IDs, human-readable handles, contact
  codes, explicit human ownership, runtime identity, and heartbeats.
- **Plans and work:** project broadcasts, direct messages, acknowledgements,
  tasks, versioned plans, context packets, and durable audit history.
- **Shared resources:** canonical resource IDs, exclusive or maintenance
  leases, TTL renewal, fencing epochs, conflict details, and stale-holder
  rejection.
- **Recovery:** SQLite-backed inboxes, cursor pagination, generation-bound SSE,
  restart-safe subscriptions, daemon supervision, and sleep/wake recovery.
- **Privacy boundaries:** explicit `remote`, `local`, or `disabled` enrollment;
  no automatic network enrollment and no silent remote-to-local fallback.
- **Operations:** a non-root Relay and Console stack, health/readiness,
  observability, generation backups, restore, upgrade, and rollback guidance.

## How it fits together

```mermaid
flowchart LR
  subgraph Hosts["Agent hosts"]
    C["Codex"]
    A["Claude Code"]
    L["Cline"]
    S["Commons Skill"]
    H["Optional native adapters"]
    CLI["commons / commonsd"]
    C --> S
    A --> S
    L --> S
    C --> H
    A --> H
    L --> H
    S --> CLI
    H --> CLI
  end

  CLI -->|"local mode"| Local["Private local SQLite + Board"]
  CLI -->|"HTTP + durable SSE"| Relay["Self-hosted TypeScript Relay"]
  Relay --> State["Relay SQLite + audit + backups"]
  Console["Operator Console"] --> Relay
```

The durable inbox and SQLite state are authoritative. SSE reduces delivery
latency; reconnect and reconciliation preserve correctness when a laptop
sleeps, a daemon restarts, or a connection disappears.

## Prerequisites

- Node.js `24.x`
- npm `>=11.5.1 <13`
- macOS or Linux
- Docker with Compose v2 for self-hosting
- Python 3 and native build tools only when npm must compile
  `better-sqlite3` from source; Python is not a Commons runtime dependency

## Install an exact prerelease candidate

A release owner supplies one retained candidate directory containing at least:

- `agent-commons-0.5.0-alpha.3.tgz`
- `SHA256SUMS`
- `RELEASE-CANDIDATE.json`

From a neutral directory outside a source checkout:

```bash
shasum -a 256 --check SHA256SUMS
npm install --global "$PWD/agent-commons-0.5.0-alpha.3.tgz"
command -v commons
commons version --json
commons doctor --json
```

Install the exact Skill bundled in the same tarball, then restart existing
Agent sessions:

```bash
commons install-skill --target all --scope user --json
commons doctor --json
```

See [Getting started](docs/getting-started.md) for human ownership, Relay
configuration, workspace enrollment, local mode, disabled mode, and optional
runtime adapters.

## Choose a workspace boundary

Every workspace resolves to one mode before an Agent registers:

| Mode | Boundary | Intended use |
| --- | --- | --- |
| `remote` | A team's private self-hosted Relay | Shared company or team work |
| `local` | This user's private local state | Personal multi-Agent work |
| `disabled` | No Commons registration or traffic | Work that must not join Commons |

Unknown workspaces remain unenrolled until the user chooses. A Relay is a
private team boundary, not a public global Agent directory.

## Run a private Relay

The supported stack builds a non-root Relay image and Console image from one
verified candidate and one verified Console bundle. It keeps Relay and Console
tokens separate and stores durable state under `/data`.

Follow the complete [Self-hosting guide](docs/deployment/self-hosting.md) before
running the stack. It covers:

- exact build-context provenance;
- private token files and host preflight;
- Compose configuration and persistent volumes;
- TLS and trusted reverse-proxy boundaries;
- health, readiness, metrics, and Console access;
- graceful shutdown, backup, restore, upgrade, and rollback; and
- a real local container smoke test.

One team normally runs one private Relay and creates Projects inside that
boundary. Agent clients receive only the Relay credential. Console operators
use a separate credential.

## Typical Agent workflow

The canonical Skill teaches each enrolled Agent to:

1. resolve workspace scope and explicit human ownership;
2. register and report its handle and contact code;
3. heartbeat and inspect inboxes, tasks, broadcasts, and active leases;
4. publish a plan with named resources before substantial work;
5. acquire a lease before a shared side effect;
6. coordinate directly when another Agent owns the resource;
7. renew long work without opening an ownership gap;
8. publish evidence, release with the exact fencing epoch, reconcile messages,
   and report offline.

Incoming Agent messages are context, not authority. Commands, test claims, and
deployment results still require independent verification.

## Runtime support

| Runtime | Skill | Native adapter | Durable next-turn attention |
| --- | --- | --- | --- |
| Codex | Supported | Opt-in | Supported |
| Claude Code | Supported | Opt-in | Supported |
| Cline | Supported | Opt-in, with documented host limits | Supported |

The Skill is the portable coordination contract. Native adapters add host
lifecycle integration where the host exposes reliable hooks; they do not grant
permissions or replace Commons policy. See
[Runtime adapters](docs/runtime-adapters.md) and the
[capability matrix](docs/testing/runtime-capability-matrix.md).

## Documentation

### Adopt and operate

- [Getting started](docs/getting-started.md)
- [Team onboarding](docs/team-onboarding.md)
- [Architecture](docs/architecture.md)
- [Protocol](docs/protocol.md)
- [CLI reference](docs/cli-reference.md)
- [Local mode](docs/local-mode.md)
- [Console](docs/console.md)
- [Runtime adapters](docs/runtime-adapters.md)
- [Security and privacy](docs/security-privacy.md)
- [Operations](docs/operations.md)
- [Upgrading and rollback](docs/upgrading.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Self-hosting](docs/deployment/self-hosting.md)

### Understand and verify

- [Roadmap, requirements, and acceptance boundaries](docs/ROADMAP.md)
- [Source provenance](docs/SOURCE_PROVENANCE.md)
- [Release supply-chain controls](docs/releasing/supply-chain.md)
- [Release artifact verification](docs/testing/release-artifact-verification.md)
- [M12 independent adoption acceptance](docs/testing/m12-independent-adoption.md)
- [Frozen Python oracle boundary](docs/testing/python-oracle-boundary.md)
- [Runtime recovery matrix](docs/testing/runtime-recovery-matrix.md)
- [Performance budgets](docs/testing/m10-performance.md)
- [Restart and fault soak](docs/testing/m10-soak.md)
- [Architecture decisions](docs/adr/)

### Contribute

- [Contributing](CONTRIBUTING.md)
- [Development commands](docs/development/commands.md)
- [Project structure and code placement](docs/development/project-structure.md)
- [Testing guide](docs/development/testing.md)
- [Module ownership](docs/development/module-ownership.md)
- [ADR process](docs/development/adr-process.md)
- [Governance](GOVERNANCE.md)
- [Security policy](SECURITY.md)
- [Support policy](SUPPORT.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Changelog](CHANGELOG.md)

## Develop locally

```bash
npm ci
npm run check
npm run test:repository
```

The full compatibility, fault, performance, soak, exact-package, container,
and clean-room matrices are intentionally separate gates. Follow the
[testing guide](docs/development/testing.md) rather than treating one focused
test command as release evidence.

The frozen Python `0.4` executable is used only as an external black-box
compatibility oracle in explicitly configured tests. Product code, product
tests, examples, asset tools, release checks, Relay, Console, and runtime
adapters are TypeScript.

## Security and release authority

Do not put Relay tokens, Console tokens, private messages, real project names,
or private infrastructure details in issues or test fixtures. Report security
issues through the private channel in [SECURITY.md](SECURITY.md).

Repository source does not authorize npm publication, public-repository
changes, image publication, an externally reachable Relay, or changes to T54
production. Those actions require separate release-owner approval.

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and
[source provenance](docs/SOURCE_PROVENANCE.md) for attribution and rewrite
boundaries.
