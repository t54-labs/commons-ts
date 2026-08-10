# Testing and evidence

Commons coordinates shared side effects, so a green unit test is not enough
for every change. Tests are organized by the boundary they prove. Contributors
should run the smallest useful loop while editing, then the complete tier
required by the affected ownership areas.

Use Node.js `24.14.0`, npm `11.19.0`, and the exact `package-lock.json` for all
reported evidence.

## Tier 0: static and documentation checks

Run these for every pull request:

```bash
npm run typecheck
npm run check:docs
npm run check:entrypoints
```

Documentation-only changes also run:

```bash
npm run test:repository
```

These commands prove TypeScript boundaries, documentation links, canonical
entry points, public-tree policy, and repository tooling. They do not prove
runtime behavior.

## Tier 1: focused workspace tests

Run focused tests during development, then the complete affected workspace:

```bash
npm run test:core
npm run test:console
npm run test:repository
```

`test:core` covers the CLI, Relay, SQLite, local Board, daemon, diagnostics,
process wrappers, and runtime adapters. `test:console` builds the Console and
runs its Relay contract, unit, browser, and asset tests.

## Tier 2: cross-process and adversarial gates

Changes to shared state, authorization, leases, streams, installers, runtime
hooks, or untrusted input require the matching named gates:

```bash
npm run test:gate:m10:fuzz
npm run test:gate:m10:leases
npm run test:gate:m10:durability
npm run test:gate:m10:security
```

These gates use real Node.js processes and fault boundaries. The complete
`test:all` source gate also exercises every SQLite schema fault boundary. A
mocked test does not replace them. Run performance and restart evidence when a change can alter
latency, memory, SQLite growth, event-loop fairness, process supervision, or
recovery:

```bash
npm run test:gate:m10:performance
npm run test:gate:m10:soak
```

The performance gate needs Docker and the frozen compatibility oracle. The
restart gate needs POSIX process signals. Both write evidence only under
ignored `.cache` directories and isolated temporary state.

## Tier 3: interoperability and complete source gates

Declared Python/TypeScript behavior is checked against an immutable Python 0.4
oracle. Set `COMMONS_PYTHON_CLI`, `COMMONS_PYTHON_BIN`, and
`COMMONS_PYTHON_SOURCE` exactly as described in the
[oracle boundary](../testing/python-oracle-boundary.md), then run:

```bash
npm run test:compatibility
npm run check:parity
npm run test:all
```

The oracle is test infrastructure only. It is not installed in the TypeScript
package or container and is not a supported runtime for this repository.

`test:all` is the complete release-relevant source gate. It may require Docker
and platform capabilities unavailable on a contributor's machine. A pull
request must state any skipped gate and why.

## Tier 4: exact-artifact acceptance

Acceptance, container, performance, self-hosting, and release evidence must use
one retained npm tarball. Create it from a clean committed worktree:

```bash
npm run check:release:candidate \
  --workspace @agent-commons/repository-tools -- \
  --output-dir ../commons-release-candidate --json
```

The output contains the tarball, `SHA256SUMS`, and
`RELEASE-CANDIDATE.json`. The manifest binds package bytes to the Git commit,
Git tree, and lockfile digest. Every later gate must verify and consume that
tarball. Do not run `npm pack` again, rebuild a substitute, or copy unverified
`dist` output into a container.

Exact-artifact evidence records:

- source commit and tree;
- lockfile SHA-256;
- npm tarball name, size, and SHA-256;
- container image ID or digest when applicable;
- platform, architecture, Node, and npm versions;
- exact commands, results, skips, and retained report paths; and
- any external capability or credential used.

The [release artifact verification](../testing/release-artifact-verification.md),
[package install lifecycle](../testing/package-install-lifecycle.md), and
[self-hosting guide](../deployment/self-hosting.md) define the detailed gates.

## Authenticated host tests

Tests that launch an authenticated Codex, Claude Code, or Cline host remain
explicit and opt-in. They can use credentials, spend model quota, and create
host-side state. A release maintainer must authorize their environment and
record cleanup. A passing simulator or generated-hook test must not be
reported as an authenticated host result.

## Evidence quality

Report exact counts and skipped cases. Keep a failing predecessor test when it
protects a regression. Do not edit generated evidence by hand, present a dirty
worktree report as release proof, or claim a platform that was not exercised.
GitHub Actions may repeat local gates, but Actions is not required to develop
or review a change locally.
