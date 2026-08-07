# ADR 0023: Strict Doctor and Durable Subscription Readiness

- Status: Accepted
- Date: 2026-08-07

## Context

The frozen Python 0.4 CLI returns exit code zero after a completed Doctor run,
even when the JSON report contains `ok=false`. Preserving that default avoids
breaking existing scripts during mixed-client migration, but it is unsafe for
CI, runtime preflight, and unattended operations that need a failing process.

Durable remote subscriptions add another distinction: an enrolled remote can
work without a subscriber, while a workspace with enabled subscription targets
depends on `commonsd`. Process liveness alone is insufficient because a live
daemon can have an unreadable registry or reconnecting workers.

## Decision

1. Preserve the default Doctor exit contract. A completed `commons doctor`
   returns zero even when its structured report has `ok=false`.
2. Add the TypeScript-only `commons doctor --strict` extension. It returns code
   2 when the completed report has `ok=false`; usage or unexpected failures keep
   their existing error paths.
3. Count enabled targets from
   `~/.commons/state/remote-subscriptions.db` through a read-only SQLite handle.
   Doctor never creates, migrates, checkpoints, or otherwise writes this
   database.
4. Require daemon readiness only when the inspected workspace is enrolled as
   remote and at least one enabled target exists. A remote workspace with no
   target remains valid without a daemon. Local and other scopes treat an
   existing daemon as optional.
5. Required readiness needs a live PID, healthy loopback endpoint, supported
   detailed subscription capability, ready workers, and a configured worker
   count matching the durable target count.
6. Doctor exposes only bounded daemon counts and reason codes. It does not copy
   worker identities, Relay credentials, messages, or external exception text
   into the aggregate report.
7. Inspect the daemon control token and remote subscription database permission
   metadata alongside the existing paths. Never return token content.
8. Render subscription status, daemon logs, Relay database state, and Doctor
   readiness as explicit human-readable output. Escape terminal control bytes
   in all new diagnostic text and log lines.
9. Record `--strict` in the command-manifest extension ledger rather than
   changing the frozen Python command row.

## Compatibility

The ordinary Doctor exit code remains compatible with Python 0.4. Strict mode,
durable target fields, daemon readiness fields, and the additional path
inspections are additive TypeScript behavior. Existing remote workspaces do not
need to run a daemon unless they explicitly configured durable subscriptions.

## Validation

- Unit tests cover ready, reconnecting, stopped, and terminal-control output.
- Real Relay HTTP tests prove a remote workspace with no target remains healthy.
- Real SQLite tests prove one enabled target makes daemon readiness mandatory,
  default Doctor remains exit zero, strict Doctor exits 2, and the registry
  modification time does not change.
- Manifest tests pin the extension and generated help surface.
