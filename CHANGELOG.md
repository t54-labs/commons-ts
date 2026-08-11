# Changelog

All notable changes to Commons TypeScript will be documented in this file.
The project follows [Semantic Versioning](https://semver.org/) and uses the
categories Added, Changed, Deprecated, Removed, Fixed, and Security when they
apply.

## [Unreleased]

## [0.5.0-alpha.2] - 2026-08-10

### Fixed

- Canonicalized Python-compatible Relay Project identifiers and display-name
  aliases across Agent, message, task, lease, status, and Console operations
  without merging existing duplicate rows that may own durable state.
- Kept Relay and Console Village Project ordering stable and case-insensitive
  instead of moving Projects when their activity or active-Agent counts change.
- Aligned top-level unknown-option and invalid-command errors with the frozen
  Python argparse behavior.
- Treated macOS `/tmp` and `/private/tmp` as segment-aware aliases in workspace
  scope rules while preserving distinct path spellings on other platforms.

## [0.5.0-alpha.1] - 2026-08-10

### Added

- Independent TypeScript implementations of the Commons CLI, Relay, Console,
  local coordination store, filesystem Board, Agent identity, messages, tasks,
  contexts, artifacts, audit history, fenced leases, runtime adapters, daemon,
  durable subscriptions, self-hosting stack, and recovery tooling.
- Codex, Claude Code, and Cline Skill and lifecycle integration packages.
- Frozen Python 0.4 differential compatibility evidence without a Python
  runtime dependency in the shipped TypeScript package or containers.
- Reproducible npm release-candidate generation with source identity,
  checksums, package inspection, and exact-artifact consumption rules.
- Security, fuzz, concurrency, durability, performance, restart, container,
  Console, compatibility, and clean-room acceptance gates.
- Contributor, conduct, security, support, governance, module ownership,
  testing, ADR, and release-process documentation.

### Changed

- Defined the project as a standalone open-source TypeScript product for
  TypeScript-native teams. T54's production service remains on its Python
  implementation.

### Fixed

- Hardened SQLite locking, failure-atomic backups and restores, audit downgrade
  detection, runtime wake receipts, local message reconciliation, lease
  cleanup, and release evidence attribution during prerelease development.

### Security

- Added descriptor-verified private state paths, bounded control-plane reads,
  redaction and installer ownership checks, generation-bound Relay cursors,
  attribution hashes, non-root containers, and exact candidate integrity
  checks.

No stable version has been released from this repository yet.
