# Architecture Decision Record process

Architecture Decision Records explain durable choices that future
contributors should not have to reconstruct from code or chat history. ADRs
live in `docs/adr` and use a four-digit sequence followed by a short kebab-case
title, for example `0043-example-decision.md`.

## When an ADR is required

Write an ADR for a change that materially affects:

- public CLI, protocol, schema, or package contracts;
- authentication, authorization, redaction, audit, or trust boundaries;
- SQLite or filesystem durability and recovery semantics;
- lease fencing, task state, inbox, cursor, or stream correctness;
- daemon, process, or runtime-host lifecycle behavior;
- compatibility promises between implementations;
- self-hosting, package, container, provenance, or release architecture; or
- a repository-wide dependency or toolchain choice.

A local refactor, narrow bug fix that restores an accepted decision, test-only
addition, or prose clarification normally does not need a new ADR.

## Status lifecycle

Use one of these statuses:

- **Proposed**: open for review and not yet authoritative;
- **Accepted**: approved and authoritative for new work;
- **Rejected**: considered but not adopted;
- **Superseded by ADR NNNN**: replaced by a newer accepted decision; or
- **Deprecated**: retained for history but no longer recommended.

An accepted ADR should not be rewritten to make a later decision look
original. Correct typographical errors without changing meaning. Use a new ADR
to reverse or materially change an accepted decision, and link both records.

## Required structure

```markdown
# ADR NNNN: Short decision title

## Status

Proposed on YYYY-MM-DD.

## Context

What problem, constraints, evidence, and rejected assumptions matter?

## Decision

What will the project do? State normative behavior precisely.

## Consequences

What becomes easier, harder, required, unsupported, or testable?
```

Add alternatives, security considerations, or acceptance evidence when they
improve the decision. Use repository-relative links and avoid private URLs,
credentials, personal paths, or internal-only context.

## Review process

1. Choose the next unused number from `docs/adr`.
2. Open the ADR as Proposed with the implementation or before a large build.
3. Request reviewers from every area in
   [module ownership](module-ownership.md).
4. Resolve factual and architectural objections with evidence.
5. A maintainer who did not solely author a high-impact decision accepts or
   rejects it under [GOVERNANCE.md](../../GOVERNANCE.md).
6. Update its status and merge it with, or before, the behavior it governs.

Acceptance means the decision and its enforcement tests agree. An ADR alone
does not prove an implementation, and an implementation without the required
ADR is not a complete architectural change.

## Follow-up

Reference the ADR from affected operator, testing, and contributor docs. If
real adoption or fault evidence invalidates an assumption, open a successor
ADR rather than silently weakening the original contract.
