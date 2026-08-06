# ADR 0015: Read-only diagnostics and backed repair

- Status: Accepted
- Date: 2026-08-06

## Context

Python 0.4 treats `doctor` as partly diagnostic and partly bootstrap behavior.
In a local scope, an ordinary invocation can initialize SQLite and Board state.
`doctor --fix` can also open the database through the normal migration path
without first preserving a recovery artifact.

That behavior is unsafe during the TypeScript migration. A command presented
as a diagnostic must not create a Board, migrate a database, contact a Relay,
or change enrollment merely because it inspected a fresh or damaged
workspace. A repair command may mutate state, but only after its authority and
recovery path are established.

## Decision

1. Ordinary `commons doctor` is side-effect free in unknown, disabled, local,
   and remote scopes. It inspects existing files and databases read-only.
2. A missing local database or Board is an error only when the resolved scope
   is local. The report directs the operator to the explicit `--fix` action.
3. Remote connectivity is attempted only for a valid remote enrollment with
   available private credentials. Requests use a two-second timeout and no
   retries. Unknown, disabled, and local scopes never contact a Relay.
4. `doctor --fix` resolves and validates workspace scope before its first
   write. A malformed scope prevents all repair work.
5. When a local database already exists, `--fix` creates a private SQLite
   online backup and verifies its integrity before opening the mutable store.
   The JSON report exposes the exact backup path.
6. After the backup gate, `--fix` opens the normal local store, applies its
   transactional migrations, synchronizes the filesystem Board, and ensures a
   private default config without replacing existing config.
7. The npm CLI does not recreate the Python shim. Diagnostics retain the
   compatibility fields for shim and PATH state, identify legacy Python
   executables, and report when one shadows the current npm CLI.
8. Relay databases remain optional on client machines. If present, doctor
   verifies integrity and current table/marker shape read-only. A legacy shape
   is reported as migration-required; doctor never starts or migrates Relay
   storage.
9. Runtime identity hints are not lifecycle-adapter evidence. Until Milestone
   8 installs and verifies hooks or plugins, every adapter reports
   `configured=false`, `status=not_implemented`, and `enforcement=skill-only`.
10. Human output escapes terminal control characters. JSON output never emits
    credential contents or URL userinfo/query values.

## Compatibility

The TypeScript report preserves the Python fields for mode, MCP requirement,
scope, user, config, local database, Board, daemon requirement, CLI shim,
Skills, runtime availability, counts, errors, warnings, and repairs. It adds
package, Node, full PATH inventory, remote configuration, Relay database,
adapter, connectivity, permission, and backup sections.

The local-scope initialization change is intentional: users must run
`commons doctor --fix` once when local state is missing. This is a safety
divergence from Python 0.4, not an accidental compatibility gap.

## Failure behavior

| Condition | Result |
| --- | --- |
| Fresh unknown or disabled workspace | Complete report; no state or network side effect |
| Local scope without state | `ok=false`; no creation; actionable `--fix` error |
| Malformed scope plus `--fix` | Fail before backup, migration, Board, or config writes |
| Existing database plus `--fix` | Verified private backup before transactional migration |
| Unsafe token-file permissions | `ok=false`; no Relay request and no token content in output |
| Missing or unreadable Skill | Structured report continues with an error |
| Legacy Relay shape | Warning plus migration details; Relay database remains unchanged |

## Verification

- Fresh-home tests assert that neither JSON nor human diagnosis creates
  `COMMONS_HOME`.
- Real local SQLite tests cover explicit repair, pending migration detection,
  pre-migration backup contents, unsupported future schema, private modes, and
  unchanged read-only metadata.
- Real TypeScript Relay HTTP tests cover authenticated remote status without
  local Board creation.
- Relay SQLite tests verify current shape and unchanged modification time.
- Process tests place a frozen Python executable before the npm executable and
  verify actionable shadowing output.
- Frozen Python 0.4 differential tests compare the shared side-effect-free
  report fields.

No package is published and no production Relay is deployed or changed by
this decision.
