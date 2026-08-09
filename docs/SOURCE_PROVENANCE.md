# Source Provenance

Commons TypeScript is a behavior-compatible rewrite of the Apache-2.0 licensed
Commons project maintained by T54 Labs.

## Rewrite baseline

- Source repository: `t54-labs/commons`
- Product commit: `88fafd0063ecfb66eb8230ffeafa5cbefa2df353`
- Source tree: `87813522bede15d292f1fddef8b2377539a019b2`
- Python distribution: `agent-commons` `0.4.0`
- License: Apache License 2.0

The target repository uses a new Git history. Source Git metadata, refs,
reflogs, local state, databases, credentials, deployment secrets, and private
runtime data must never be copied into this repository.

## Import policy

Existing TypeScript, JavaScript, CSS, Skill, documentation, and visual assets
may be adapted only when their source paths are present in
`compatibility/source-import-allowlist.json`. Each imported commit must:

1. identify the source path and baseline commit in its commit message or body;
2. retain applicable Apache-2.0 notices and third-party attribution;
3. pass current-tree secret and private-data checks before commit;
4. exclude generated runtime state and internal deployment configuration;
5. update the allowlist before importing a new source area;
6. replace Python-owned behavior with TypeScript rather than copying Python
   source into the target tree.

### Temporary compatibility-oracle exception

`compatibility/oracle/agent-commons-0.4.0-88fafd.tar.gz` is the only temporary
exception to item 6. It is a deterministic, reduced `git archive` containing
only the Python package and its Apache-2.0 packaging files from the frozen
product commit. It is test input, is excluded from the npm package, and must
never be imported or executed by production TypeScript code.

The public PyPI `agent-commons==0.4.0` wheel was built from an earlier source
state and is not byte- or behavior-equivalent to the frozen rewrite baseline,
despite sharing the version number. Compatibility tests therefore verify the
archive SHA-256 before installation and independently verify the installed
module fingerprint. The archive remains an isolated conformance fixture for
the declared compatibility line. Removing or replacing it requires a future
compatibility-support ADR; it is unrelated to the operation or retirement of
the Python product.

Sanitized compatibility fixtures are derived observations, not production data.
They must use synthetic identities, paths, messages, tokens, hosts, and project
names. Fixture generation records the source commit and normalization rules.

## Release attribution

`LICENSE` and `NOTICE` must be included in source archives, npm package
contents, container images where practical, and GitHub release artifacts. The
release-content check is a blocking gate.
