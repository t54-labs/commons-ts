# ADR 0034: Independent TypeScript product

## Status

Accepted on 2026-08-09.

## Context

The original rewrite plan assumed that the TypeScript implementation would
eventually replace the T54 Python production Relay and retire the PyPI package.
That is not the product objective.

T54 will continue operating its current Python implementation. The TypeScript
repository exists so TypeScript-native teams can adopt, extend, and self-host a
complete Commons implementation without taking a Python runtime dependency.
Treating the repository as an internal cutover project adds unrelated
production risk, creates false deprecation commitments, and makes clean-room
adoption evidence secondary to T54-specific infrastructure.

## Decision

1. Build and release Commons TypeScript as an independent open-source product.
2. Keep the T54 Python Relay, its data, and the PyPI distribution outside this
   repository's deployment and retirement plan.
3. Retain the frozen Python implementation only as a compatibility oracle. It
   is test infrastructure, not a production dependency or an implied support
   deadline.
4. Preserve mixed Python/TypeScript protocol and SQLite conformance where
   declared. Compatibility enables optional adopter-controlled state import and
   mixed teams; it does not require either implementation to replace the other.
5. Define general-availability acceptance through a clean-room adopter: exact
   npm/container artifacts, fresh credentials and state, self-hosted Relay and
   Console, real Codex/Claude Code/Cline collaboration, backup/restore,
   upgrade, and rollback.
6. Keep npm publication, public repository changes, GitHub Releases, and any
   externally reachable demonstration deployment behind explicit
   release-owner approval.
7. Do not deploy, shadow, migrate, or cut over `commons.t54.ai` as part of this
   Roadmap.

## Consequences

- Milestone 12 becomes independent adoption and GA rather than T54 production
  cutover. The former Python-retirement milestone is removed.
- Release documentation targets new TypeScript adopters first and treats import
  from compatible Python state as an optional adopter capability.
- Rollback means restoring an adopter backup or previous TypeScript release,
  not switching T54 production back to Python.
- The shipped npm package and container remain Python-free. Compatibility CI
  may continue invoking the pinned oracle indefinitely.
- T54 can adopt selected TypeScript components later through a separate,
  explicitly approved plan without changing this product's definition of done.
