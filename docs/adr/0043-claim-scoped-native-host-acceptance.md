# ADR 0043: Scope native-host acceptance to published capability claims

## Status

Accepted.

## Context

Commons integrates with Codex, Claude Code, and Cline at two different
boundaries:

1. a reproducible product boundary consisting of the canonical Skill, packaged
   CLI, native hook files, lifecycle translation, guarded side effects,
   durable Relay receipt, and restart recovery; and
2. a provider-account boundary in which a paid, authenticated model happens to
   select a tool and the host emits the corresponding native callback.

The second boundary depends on credentials, quota, account policy, model
behavior, and vendor availability that are not part of the Commons product.
Requiring all maintainers or downstream teams to possess three vendor accounts
would make an otherwise reproducible open-source release non-reproducible. It
would also encourage unsafe credential handling in CI.

At the same time, a direct execution of a generated hook or a fixture host must
never be presented as evidence that an authenticated model used that hook.

## Decision

Release acceptance is scoped to the capabilities that Commons publishes as
supported for each runtime.

A runtime's `works with`, `automatic lifecycle`, `passive Relay receipt`, or
`next-turn attention` claim is release-blocking only when the exact npm
artifact proves all product-owned parts of that claim:

- canonical Skill installation and upgrade;
- structural native configuration merge and uninstall;
- execution of the installed native handler with recorded and adversarial
  payloads;
- guarded resource acquisition, conflict denial, fencing, and cleanup;
- stable identity across the lifecycle events claimed for that host;
- durable inbox attention and restart/reconnect recovery; and
- at least one real host-process discovery run for the specific host version
  when the claim depends on host discovery rather than a documented file
  contract.

Provider-authenticated model actions and native trust or re-trust workflows are
supplemental evidence unless the capability matrix explicitly marks them as a
supported product claim. A supplemental row remains `Open` until it is run; it
does not silently become `Pass`, and fixtures cannot satisfy it.

Every report must state whether evidence came from an exact-package protocol
runner, a real unauthenticated host process, or a provider-authenticated model
process. Documentation must retain host-version and upstream fail-open
limitations.

## Consequences

- Commons can make a reproducible release without collecting provider
  credentials or spending model quota in CI.
- The runtime matrix remains honest: Codex's authenticated action can be
  reported as passed while equivalent Claude Code and Cline rows remain open.
- Open supplemental rows do not weaken lease, privacy, recovery, or hook
  enforcement tests, all of which remain release-blocking.
- A future release may promote an authenticated or trust workflow to a
  supported claim only after adding a reproducible gate and updating the
  capability matrix.

