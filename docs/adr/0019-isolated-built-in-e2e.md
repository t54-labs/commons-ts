# ADR 0019: Optional isolated built-in E2E execution

- Status: Accepted
- Date: 2026-08-06
- Milestones: M6.11, M10

## Context

Python 0.4 runs `commons test e2e` directly against the selected Commons Home.
The command creates Agents, tasks, plans, messages, leases, artifacts, and audit
events. That behavior is useful for debugging but surprising for a default
self-test because it permanently mixes synthetic fixtures with real local
coordination history. The accepted `--keep-artifacts` option did not change the
behavior.

Runtime prepare/verify has a different purpose. Two real Agent sessions must
share its manifest and durable evidence, so that workflow intentionally uses
the configured Commons Home.

## Decision

The TypeScript `commons test e2e` command preserves Python 0.4 behavior by
default: it runs against the configured Commons Home and returns process status
zero for a completed command even when the payload reports `ok: false`.

- `--isolated` runs in a private temporary Home and removes it after assembling
  the result.
- `--isolated --keep-artifacts` preserves that Home and returns its path as
  `artifacts_dir`.
- `--strict` makes a known scenario failure return nonzero so CI cannot report
  a false pass. Unknown scenario discovery remains a successful query with
  `ok: false` and exit code zero.
- `--keep-artifacts` without `--isolated` remains accepted for Python command
  compatibility and does not alter the in-place lifecycle.

Runtime prepare/verify remains in place. Its manifest and prompts are private,
and verification binds evidence to both generated Agent names, their owned
tasks and plans, message direction, lease holder, denial actor, resource, and
manifest creation time.

## Consequences

Existing scripts retain Python output, exit status, and side effects. CI and
operators that do not want synthetic history can opt into `--isolated
--strict`. Changing those options into defaults remains a future versioning
decision that requires the explicit compatibility approval defined by M1.12.

## Verification

- CLI tests prove compatible in-place behavior, isolated cleanup, preserved
  isolated artifacts, and strict result classification.
- The exact npm tarball runs all six isolated scenarios.
- Python and TypeScript process tests compare each scenario's semantic contract
  and durable SQLite/Board evidence.
- Runtime tests reject messages and denials that are not attributable to the
  two expected Agent roles.
