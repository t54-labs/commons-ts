# Frozen Python test parity

## Purpose

Milestone 10 does not treat a similar TypeScript test count as migration
evidence. The frozen Python 0.4 baseline contains 41 core tests and two release
tests. Every one of those 43 named cases is bound to a live TypeScript Vitest
case or to an observable field emitted by the exact npm package lifecycle gate.

The executable ledger is
[`compatibility/python-test-parity.json`](../../compatibility/python-test-parity.json).
It records the frozen source commit, both source-file hashes, the complete case
set hash, current evidence, and a rationale for every consolidation or
implementation-specific replacement.

## Coverage meanings

- `equivalent` preserves the same boundary and assertions in one TypeScript
  test.
- `consolidated` moves one Python test across clearer TypeScript module
  boundaries or combines several assertions in a stronger product-level test.
- `superseded` replaces implementation-specific Python behavior with an
  approved TypeScript product contract. These cases cite the applicable ADR in
  their rationale and retain an exact artifact or end-to-end gate.

The superseded cases are limited to the built-in E2E expansion, npm-native
Skill and bin distribution, virtualenv isolation, neutral-directory package
installation, the four-way mixed Relay matrix, and npm release metadata. Their
decisions are recorded in ADR 0001, ADR 0002, and ADR 0019.

## Machine gate

Run the ledger check alone:

```bash
npm run check:parity
```

Run it with the complete TypeScript core suite:

```bash
npm run test:gate:m10:parity
```

The checker parses TypeScript and JavaScript with the TypeScript compiler API.
It rejects:

- a changed frozen commit, source hash, case count, or canonical case-set hash;
- a missing, duplicated, or unexpected Python test name;
- a missing or renamed Vitest case;
- a missing exact-package evidence marker;
- a path outside the repository or a symlinked evidence file; and
- a missing consolidation rationale.

This gate proves ownership and executable evidence for the old suites. It does
not replace the behavior tests themselves, mixed-process compatibility, the
exact npm package lifecycle, or the later M10 fuzz, stress, fault-injection,
performance, soak, and independent-review gates.
