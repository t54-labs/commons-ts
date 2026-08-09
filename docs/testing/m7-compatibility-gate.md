# M7 compatibility gate

This is the pre-adoption exit gate for the TypeScript remote client, durable
subscriber, and Relay. It proves that the code is eligible to enter a later
clean-room self-hosting exercise. It does not connect to, mutate, deploy, or
replace the T54 production Relay.

## Required toolchain

- Node.js 24.14.0
- npm 11.19.0 through Corepack
- the digest-pinned Python package archive from source commit `88fafd` in an
  isolated virtual environment
- macOS and Linux runners

The public PyPI 0.4.0 wheel is not the oracle because it predates the frozen
source commit while retaining the same package version. A TypeScript bootstrap
verifies the tracked archive SHA-256, installs it outside the repository, and
compares both extracted and installed module fingerprints before any test can
use it as an oracle.

## One-command gate

After setting `COMMONS_PYTHON_CLI`, `COMMONS_PYTHON_BIN`, and
`COMMONS_PYTHON_SOURCE` to the verified isolated Python 0.4 environment, run:

```bash
npm run test:gate:m7
```

The command runs four independently bounded layers. It deliberately removes
the oracle variables from the first layer so the expensive mixed-process tests
run only once, in their serialized compatibility layer. The source suite uses
at most two Vitest workers so clean two-core runners do not oversubscribe real
CLI, Relay, SQLite, and Git child-process tests:

1. the complete TypeScript typecheck and test suite;
2. the live frozen-Python CLI manifest comparison against all 95 leaf commands;
3. the real-process Python/TypeScript client/Relay matrix; and
4. the exact npm tarball installation, upgrade, Skill, PATH, native SQLite,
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
owns clean-room adopter deployment, TypeScript upgrade/rollback rehearsal, and
all protected public release decisions.

## Accepted milestone evidence

Commit `9c111b8cea3ed55bfc5a79db579f0f31b6c85168` passed workflow run
`31191592390`: macOS job `92909464859` and Ubuntu job `92909464902` both
completed successfully. The complete, machine-readable decision and explicit
non-claims are stored in
`compatibility/reports/m7-remote-shadow-readiness.json`.
