# M7 compatibility gate

This is the pre-shadow exit gate for the TypeScript remote client, durable
subscriber, and Relay. It proves that the code is eligible to enter a later
read-only shadow exercise. It does not connect to, mutate, deploy, or cut over
the production Relay.

## Required toolchain

- Node.js 24.14.0
- npm 11.19.0 through Corepack
- the published `agent-commons==0.4.0` Python package in an isolated virtual
  environment
- macOS and Linux runners

The Python executable is not trusted merely because its version string matches.
The compatibility and package verifiers compare the frozen Python module
fingerprint before using it as an oracle.

## One-command gate

After setting `COMMONS_PYTHON_CLI` and `COMMONS_PYTHON_BIN` to the isolated
Python 0.4 environment, run:

```bash
npm run test:gate:m7
```

The command runs three independently bounded layers:

1. the complete TypeScript typecheck and test suite;
2. the real-process Python/TypeScript client/Relay matrix; and
3. the exact npm tarball installation, upgrade, Skill, PATH, native SQLite,
   built-in E2E, and uninstall lifecycle.

The mixed matrix starts real operating-system processes on loopback TCP ports
and uses real isolated SQLite files. Its four pairings are:

| Client | Relay |
| --- | --- |
| Python 0.4 | Python 0.4 |
| Python 0.4 | TypeScript |
| TypeScript | Python 0.4 |
| TypeScript | TypeScript |

Framework request injection, mocked clients, and direct handler invocation do
not satisfy this gate. A skipped pairing is not a pass.

## Continuous enforcement

`.github/workflows/m7-compatibility.yml` runs the same gate on macOS and Linux
for every pull request and every push to `main`. Actions are pinned to immutable
commit SHAs. The workflow has read-only repository permissions, a 30-minute
job bound, fail-fast disabled so both platform results remain visible, and
concurrency cancellation for superseded commits.

M7 closes only after both jobs pass on the milestone commit. M12 separately
owns read-only production-copy shadowing, deployment, rollback rehearsal, and
all protected production decisions.
