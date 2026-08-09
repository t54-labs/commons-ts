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

`fixtures/console/python-0.4.json` captures all 14 authenticated responses used
by the frozen Python Console fixture. Human owner, handle prefix, and host
labels are normalized to synthetic values; session cookies and access tokens
are omitted. Contract tests use the fixture to prevent incomplete TypeBox
response allowlists from silently dropping compatible fields.
