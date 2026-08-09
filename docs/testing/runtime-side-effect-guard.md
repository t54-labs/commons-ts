# Runtime side-effect guard

The shared runtime hook performs Commons coordination before a supported host
tool can create a shared side effect. It never grants host permission. A
successful guard returns `decision: neutral`; Codex, Claude Code, or Cline still
applies its own permission and sandbox policy.

## Guard sequence

1. Run the shared scope, identity, heartbeat, inbox, and lease preflight.
2. Map the native tool input to a sorted set of canonical Commons resources.
3. Refresh the idempotency claim before and after bounded external operations.
   If another recovery process has taken the claim, stop without releasing
   grants that the new owner may already have recovered.
4. Reconcile fenced grants persisted in
   `~/.commons/state/runtime-hooks.db` with active local or Relay leases.
5. Recover a same-holder lease when acquisition succeeded before local state
   persistence.
6. Renew an owned lease only when it enters the second half of its requested
   TTL, with a minimum 60-second renewal window.
7. Acquire missing resources in canonical order.
8. If a later acquisition is denied, release only leases acquired by this
   invocation in reverse order with their exact fencing epochs.
9. Persist a policy denial for the exact native invocation. Transient gateway
   and rollback failures remain retryable and keep any unreleased grants in
   private state for later cleanup.

Read-only tools do not open a lease session. Explicit `commons ... --resource`
guarded wrappers own their lease lifecycle and are not double-acquired.
Package scripts are arbitrary code and must run through `commons run` with an
explicit resource. Unmapped external effects, unknown Commons commands,
path-qualified executable impostors, ambiguous compound commands, paths
outside the enrolled workspace, symbolic or hard-linked write targets, and
missing guard configuration fail closed. New descendants remain valid only
when their nearest existing physical ancestor is canonical and contained by
the enrolled workspace. See ADR 0032.

## Verification

- `runtime-resource-mapping.test.ts` covers canonical mapping, shell evasion,
  explicit command allowlists, package scripts, and physical path containment.
- `runtime-hook-state-store.test.ts` covers schema v1/v2-to-v3 migration,
  fenced persistence, session cleanup state, crash reopen, claim renewal, and
  exact-epoch deletion.
- `runtime-side-effect-guard.test.ts` covers ordered acquisition, reuse,
  renewal, orphan recovery, conflict rollback, interrupted-persistence rollback,
  and rollback failure retention.
- `runtime-preflight.test.ts` covers neutral success, persisted denial, replay,
  and missing-guard failure.
- `runtime-side-effect-gateway.test.ts` runs real local SQLite and loopback
  Relay HTTP conflicts. Its local case also proves partial acquisition rollback
  through the production coordinator.

## Adjacent boundary

M8.4 now owns task/session completion, cancellation, crash cleanup, final inbox
reconciliation, fenced release of persisted grants, and the offline transition.
See `runtime-lifecycle-cleanup.md`. Codex, Claude Code, and Cline native
boundaries are covered separately in `runtime-codex-hooks.md`,
`runtime-claude-hooks.md`, and `runtime-cline-hooks.md`. Current-session wake,
authenticated cross-runtime recovery, and wider host/version matrices remain
M8.8-M8.10 work.
