# Compatibility Artifacts

This directory contains sanitized, machine-readable observations from the
frozen Python Commons baseline. It is the executable input to differential and
migration tests, not a place for production data.

Rules:

- every artifact records its source commit and schema version;
- identities, projects, hosts, paths, messages, tokens, and timestamps are
  synthetic or normalized;
- nondeterministic fields are normalized by an explicit rule;
- accepted TypeScript differences require an ADR and fixture update;
- no target production module imports Python code or these fixtures at runtime;
- Python is used only as an external compatibility oracle during the migration
  support window.

The [frozen-oracle boundary](../docs/testing/python-oracle-boundary.md) defines
the TypeScript-owned bootstrap, fixed hashes, CI isolation, and retirement
conditions. Compatibility tests require explicit `COMMONS_PYTHON_CLI`,
`COMMONS_PYTHON_BIN`, and `COMMONS_PYTHON_SOURCE` paths; they never discover an
ambient interpreter.

`source-baseline.json` identifies the exact source tree and the complete Python
surface that must be replaced before the zero-Python gate can close.

`reports/typescript-0.5.0-alpha.1.json` and
`reports/typescript-0.5.0-alpha.2.json` are retained compatibility evidence for
the immutable alpha.1 and alpha.2 packages.
`reports/typescript-0.5.0-alpha.3.json` is the current M10 compatibility
decision for the independent TypeScript product. It links every accepted
extension or safety correction to its ADR, migration note, and version
decision. `npm run check:compatibility-report` selects the report matching
`packages/agent-commons/package.json`, then verifies that report, the frozen
oracle digest, and the closed migration ledger. These reports are
interoperability evidence; they are not a T54 production migration or a Python
retirement plan.

`fixtures/console/python-0.4.json` captures all 14 authenticated responses used
by the frozen Python Console fixture. Human owner, handle prefix, and host
labels are normalized to synthetic values; session cookies and access tokens
are omitted. Contract tests use the fixture to prevent incomplete TypeBox
response allowlists from silently dropping compatible fields.
