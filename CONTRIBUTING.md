# Contributing to Commons TypeScript

Thank you for helping make Commons useful to TypeScript-native teams. This
repository is an independent TypeScript implementation of Commons. T54's
production service remains on its Python implementation; the frozen Python
0.4 executable used by selected tests is a compatibility oracle, not a runtime
dependency for this project.

By participating, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Security vulnerabilities must follow [SECURITY.md](SECURITY.md), not the public
issue tracker.

## Before you start

Use a GitHub issue for a reproducible bug, a focused feature request, or a
non-sensitive design question. For a substantial protocol, storage, security,
public API, or deployment change, discuss the boundary before implementation
and expect an Architecture Decision Record. Small fixes do not need an issue
when the pull request can explain the problem and proof clearly.

External contributors do not need access to a T54 Relay. Repository
coordination happens through public issues and pull requests.

## Development environment

The supported contributor toolchain is:

- Node.js `24.14.0`;
- npm `11.19.0`;
- Git; and
- Python 3, `make`, and a C/C++ compiler only when `better-sqlite3` must build
  from source through `node-gyp`.

Install the exact lockfile from the repository root:

```bash
corepack enable npm
corepack install --global npm@11.19.0
test "$(node --version)" = "v24.14.0"
test "$(npm --version)" = "11.19.0"
npm ci
```

On macOS, install the Xcode Command Line Tools and Python 3. On Debian or
Ubuntu, install `python3` and `build-essential`. Do not reuse `node_modules`
from another operating system or bypass the root `allowScripts` policy.

See [Developer commands](docs/development/commands.md) for the canonical
command surface.

## Choose the proof for your change

Run the smallest focused test that proves the changed boundary while
developing, then run the required repository checks before requesting review.
At minimum, documentation-only changes require:

```bash
npm run check:docs
npm run typecheck
npm run test:repository
```

Product changes normally also require:

```bash
npm run test:core
```

Changes to interoperability, runtime hooks, security boundaries, persistence,
the Relay, Console, containers, or release tooling require their named gates.
The complete tiers and exact-artifact rules are defined in
[Testing](docs/development/testing.md). Do not replace an exact-artifact gate
with a source-tree test and describe the result as equivalent.

Authenticated model-host tests are opt-in because they may use credentials and
incur external model usage. Never add them to an ordinary local or CI command
without an explicit design decision.

## Keep changes reviewable

- Write code, tests, documentation, commit messages, and public discussion in
  English.
- Keep one coherent concern per commit. Do not mix cleanup with behavior
  changes.
- Preserve public CLI and protocol behavior unless the change deliberately
  updates the contract and its compatibility evidence.
- Add or update tests for behavior changes. A regression fix should include a
  predecessor-red test whenever practical.
- Use structured parsers and schemas for structured input. Do not add ad hoc
  parsing where a typed boundary exists.
- Keep secrets, local state, credentials, private URLs, and personal paths out
  of commits, fixtures, logs, screenshots, and generated artifacts.
- Update affected operator and adopter documentation in the same pull request.
- Follow [Module ownership](docs/development/module-ownership.md) when a change
  crosses review domains.
- Follow the [ADR process](docs/development/adr-process.md) for durable
  architectural decisions.

## Pull requests

A pull request should include:

1. the user-visible or operator-visible problem;
2. the chosen behavior and important alternatives;
3. the exact files and contracts affected;
4. tests run with exact commands and results;
5. security, compatibility, data, and rollback considerations; and
6. screenshots or recordings for visible Console changes.

Mark incomplete work as draft. Reviewers may ask for a smaller change, an ADR,
adversarial tests, or exact-artifact evidence before approval. The author must
resolve review threads or explain why a requested change should not be made.

Do not publish packages, create tags, deploy public services, or change
repository visibility as part of a contribution unless a release maintainer
has explicitly authorized that operation. The release process is documented in
[Release process](docs/development/release-process.md).

## Licensing

By submitting a contribution, you agree that it may be distributed under the
repository's Apache License 2.0. You confirm that you have the right to submit
the contribution and any included assets.
