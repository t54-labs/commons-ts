# M10 structured-input fuzzing

## Purpose

The M10.2 gate sends generated, untrusted values through the same parsers,
stores, HTTP handlers, path logic, and native runtime translators used by the
product. It checks stable failure behavior and durable-state integrity rather
than treating a process that merely stays alive as success.

Run the complete deterministic gate from the repository root:

```bash
npm run test:gate:m10:fuzz
```

The default gate performs 3,450 generated cases. Set `COMMONS_FUZZ_RUNS` to an
integer from 1 through 5,000 to change the run count for each property:

```bash
COMMONS_FUZZ_RUNS=1000 npm run test:gate:m10:fuzz
```

## Covered boundaries

The gate uses fixed seeds and covers:

- every Python-compatible and TypeScript-only CLI leaf command with mutated
  binary-string options, both with and without `--json`;
- remote scope TOML enrollment and resolution with Unicode and control values;
- human profile, Agent handle normalization, attribution, length, and
  idempotence;
- canonical resource IDs and artifact source/destination containment;
- authenticated Relay HTTP bodies across Agent, message, task, and lease
  routes on an ephemeral loopback server;
- inbox and Console cursors, server caps, duplicate prevention, and SQLite
  integrity;
- direct and broadcast message payload fields; and
- Codex, Claude Code, and Cline hook translation plus canonical hook envelope
  and result parsing.

Accepted values must preserve their documented invariants. Rejected values
must produce a bounded `CommonsError` or a bounded non-5xx JSON HTTP response.
The Relay and local stores must still pass SQLite integrity checks after every
generated sequence. Runtime translation must discard unrelated private input
fields.

## Seeds and replay

The nine properties use fixed seeds `0x100201` through `0x100209`. Fast-check
prints the seed, shrink path, and smallest counterexample on failure. Preserve
all three in the issue or review record, add a direct regression for any
product defect, and keep the fixed seed so the original sequence remains part
of the normal gate.

## Test boundary

The HTTP property binds only to `127.0.0.1` on an ephemeral port and uses an
isolated temporary Commons home. The suite does not contact a configured or
production Relay, launch authenticated model hosts, publish packages, or
retain generated state.

This gate does not replace the M10 lease linearizability, stream durability,
migration fault-injection, malicious-content, performance, or soak gates.
Those require multi-process schedules, explicit fault points, larger data
sets, or elapsed-time observation that property generation alone cannot prove.
