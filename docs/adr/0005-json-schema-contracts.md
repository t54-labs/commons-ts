# ADR 0005: TypeBox 1.x as the JSON Schema Source

- Status: Accepted with complete-contract generation gate
- Date: 2026-08-05
- Roadmap: M1.5, M3.2

## Context

Commons accepts untrusted input from CLI arguments, TOML and JSON files, HTTP,
SSE, runtime hooks, and Console requests. Static TypeScript types disappear at
runtime, while manually duplicated TypeScript and JSON Schema definitions
would drift. The protocol also needs committed, framework-independent JSON
Schema artifacts for the Python compatibility window.

TypeBox 1.x targets TypeScript 6 through 7, emits standard JSON Schema, is ESM
only, and infers static TypeScript types from the same definitions.

Primary reference:

- <https://github.com/sinclairzx81/typebox>

## Decision

1. Pin `typebox` 1.3.10 for protocol schema construction.
2. Use only standard JSON Schema-compatible TypeBox types in wire contracts.
   JavaScript-only extended types are forbidden in public schemas.
3. Keep schemas independent of Fastify. Fastify consumes the generated schema;
   it does not own the contract.
4. Require full object schemas at validated HTTP seams, as required by Fastify
   5.
5. Start compatibility routes with an object-body boundary that preserves the
   Python Relay's accepted extra fields. Narrow field validation lands only
   with differential fixtures proving that the change is compatible.
6. Generate committed JSON Schema and OpenAPI artifacts from reviewed source
   schemas. CI fails when generated artifacts are stale.
7. Response schemas are allowlists and therefore require explicit
   compatibility fixtures before activation; an incomplete response schema
   must never silently remove fields.
8. Exactly one schema system is allowed in production. Ad hoc Zod, Joi, or
   hand-maintained duplicate validators are not added beside TypeBox.

## Evidence

The first schema is consumed by Fastify 5.11.2 under TypeScript 7.0.2 and
Node.js 24.14.0. It rejects non-object JSON bodies while preserving compatible
extra registration and heartbeat fields. Real-socket identity tests pass with
the schema active.

## Remaining acceptance gates

- Model every HTTP, SSE, CLI JSON, config, runtime-hook, and Console contract.
- Prove nullable fields, defaults, unions, recursive values, extra-property
  policy, and stable validation errors.
- Generate and freshness-check standalone JSON Schema and OpenAPI artifacts.
- Differential-test every schema against the frozen Python request corpus.
- Activate reviewed response allowlists only after field-completeness tests.

## Alternatives considered

### `@sinclair/typebox` 0.x

The maintained 0.x line targets the older TypeScript generation. The rewrite
already targets TypeScript 7 and ESM, so 1.x is the coherent baseline.

### Zod

Zod has strong application ergonomics, but Commons is JSON Schema-first for
Fastify, independent protocol artifacts, and mixed-language compatibility. A
second generation layer would add drift risk.

## Rollback

Replace TypeBox only by regenerating every committed contract and passing the
complete Python/TypeScript differential suite. Callers consume JSON Schema and
versioned wire types, not TypeBox implementation objects.
