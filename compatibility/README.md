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

`source-baseline.json` identifies the exact source tree and the complete Python
surface that must be replaced before the zero-Python gate can close.

