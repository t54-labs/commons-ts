# ADR 0002: npm Workspace with One Published Deep Package

- Status: Accepted
- Date: 2026-08-05
- Roadmap: M1.2

## Context

Commons has several important internal seams: contracts, coordination policy,
SQLite/filesystem storage, Relay transport, CLI/process behavior, runtime
adapters, and test orchestration. Treating every seam as an npm package would
make the installation graph and release process public complexity. The user
experience requires one global installation that provides `commons`,
`commonsd`, the Relay, and the canonical Skill.

The repository also contains independently built applications and tools: the
React/Phaser Console, Remotion video, demo, and repository asset/release tools.

## Decision

1. Use npm workspaces with one committed root `package-lock.json`.
2. Publish exactly one runtime package: `packages/agent-commons`, named
   `agent-commons`.
3. Keep contracts, core, config, storage, client, Relay, CLI, runtime adapters,
   Skill, and built-in test runner as deep internal modules inside that package.
4. Export only the CLI binaries and a deliberately versioned protocol surface.
   Internal module paths are not public package exports.
5. Keep `apps/console`, `apps/video`, `examples/multi-agent-demo`, and
   `tools/repository` as private workspaces.
6. Use TypeScript project references for workspace build order.
7. Emit unbundled ESM with declarations and source maps for the runtime package.
   Vite and Remotion retain their application-specific build systems.
8. Start without Turborepo, Nx, or a second package manager. Add orchestration
   only when measured build cost requires it.
9. Release from one exact `npm pack` tarball. Private workspaces are never
   published as hidden runtime dependencies.

## Repository shape

```text
packages/agent-commons/
  src/
    contracts/
    core/
    config/
    storage/
    client/
    relay/
    cli/
    runtime-adapters/
    test-runner/
  skill/SKILL.md
apps/console/
apps/video/
examples/multi-agent-demo/
tools/repository/
```

These directories describe implementation locality, not additional public
interfaces. Each deep module exposes one small internal interface through its
own `index.ts`; callers do not import implementation files.

## Consequences

### Positive

- users install one package and resolve one executable family;
- one version identifies CLI, Relay, protocol implementation, and Skill;
- package provenance and exact-artifact checks cover the whole runtime;
- internal refactors do not require publishing coordinated package graphs;
- deep module seams remain testable without becoming public npm contracts.

### Costs

- the runtime package is larger than a CLI-only package;
- internal compile dependencies require disciplined import constraints;
- the Console cannot depend on arbitrary internal types and must consume the
  exported protocol schema or generated artifacts;
- a future independent SDK requires an explicit extraction ADR.

## Alternatives considered

### Publish `@commons/contracts`, `@commons/core`, and other internal packages

Rejected because it exposes implementation seams, multiplies versioning and
provenance, and complicates a lightweight global installation.

### One root package without workspaces

Rejected because Console, video, demo, and tooling have independent dependency
and build surfaces that should not enter the runtime tarball.

### Bundle all runtime code into one executable

Deferred. Bundling can complicate native SQLite, dynamic Skill/static files,
license inspection, stack traces, and exact package tests. It can be evaluated
later from measured startup or install evidence.

## Verification

- `npm ci` from a clean clone links all workspaces deterministically.
- TypeScript project references reject invalid dependency direction.
- `npm pack --dry-run` contains only the runtime package, Skill, license,
  notice, README, and intended compiled files.
- installing the exact tarball exposes both binaries from a neutral directory.
- running the packaged Relay and CLI does not resolve source workspace files.

