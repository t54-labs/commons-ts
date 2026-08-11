# Developer commands

## Canonical surface

The repository uses one npm workspace install and root-level npm commands.
There is no Makefile, Python source tree, per-workspace install, or hidden
wrapper required for ordinary development. Python is not a Commons runtime
dependency, but contributors need a system Python 3 executable and native
compiler toolchain in case `better-sqlite3` must build from source instead of
using a prebuilt binary.

Install these native prerequisites before `npm ci`:

- macOS: install the Xcode Command Line Tools with `xcode-select --install`,
  then install Python 3 from Homebrew or python.org;
- Debian or Ubuntu: run
  `sudo apt-get install --yes python3 build-essential`; and
- other supported Unix environments: provide Python 3, `make`, and a C/C++
  compiler accepted by `node-gyp`.

The root `allowScripts` policy permits the pinned `better-sqlite3` install
script. A missing prebuilt binary must fail visibly unless the native toolchain
above is available; do not bypass the allowlist or reuse another platform's
`node_modules` directory.

Use Node.js `24.14.0` and npm `11.19.0`, then install the exact lockfile:

```bash
corepack enable npm
corepack install --global npm@11.19.0
test "$(node --version)" = "v24.14.0"
test "$(npm --version)" = "11.19.0"
npm ci
```

Run the smallest command that proves the affected boundary:

| Purpose | Command |
| --- | --- |
| Build every workspace | `npm run build` |
| Type-check every workspace | `npm run typecheck` |
| Run ordinary source checks | `npm run check` |
| Check runtime dependency cycles and architecture boundaries | `npm run check:architecture` |
| Enforce the reviewed file/function maintainability ratchet | `npm run check:maintainability` |
| Test the CLI, Relay, storage, daemon, and runtime package | `npm run test:core` |
| Run frozen-Python interoperability and exact-package gates | `npm run test:compatibility` |
| Build the Console | `npm run build:console` |
| Run the TypeScript Relay and Console browser gate | `npm run test:console` |
| Check the product video | `npm run check:video` |
| Render the social poster | `npm run render:poster` |
| Check documentation links and paths | `npm run check:docs` |
| Check current and remote-complete public history | `npm run check:public` |
| Validate source release metadata | `npm run check:release:source` |
| Build and inspect two reproducible npm candidates | `npm run check:release` |
| Run the repository hygiene gate | `npm run test:repository` |
| Verify all 43 frozen Python tests have live TypeScript evidence | `npm run check:parity` |
| Run the parity ledger plus complete TypeScript core tests | `npm run test:gate:m10:parity` |
| Fuzz every structured CLI, Relay, configuration, path, and runtime-hook boundary | `npm run test:gate:m10:fuzz` |
| Stress Relay lease linearizability across real Node.js processes | `npm run test:gate:m10:leases` |
| Prove 500+ message pagination, archive, SSE replay, and cursor recovery | `npm run test:gate:m10:durability` |
| Fault every SQLite migration statement and prove rollback, backup, audit, and recovery | `npm run test:gate:m10:migrations` |
| Exercise malicious inputs and the shared Codex/Claude Code/Cline installer ownership protocol | `npm run test:gate:m10:security` |
| Benchmark CLI, Relay, Console, SSE, memory, SQLite, and the exact-tarball container against explicit budgets | `npm run test:gate:m10:performance` |
| Soak Relay, subscriber, SSE replay, SQLite contention, clock changes, and process suspend/resume faults | `npm run test:gate:m10:soak` |
| Run every release-relevant gate, including compatibility | `npm run test:all` |

The [migration fault-injection matrix](../testing/m10-migration-fault-injection.md)
defines the 100 real SQLite statement boundaries and recovery assertions.

`npm run test:all` requires `COMMONS_PYTHON_CLI` and
`COMMONS_PYTHON_BIN`, plus `COMMONS_PYTHON_SOURCE`, to point to the frozen
Python 0.4 oracle. Python remains an external differential-test process during
the declared compatibility window; it is not a repository build or production
runtime dependency. The
[compatibility gate](../testing/m7-compatibility-gate.md) and
[frozen-oracle boundary](../testing/python-oracle-boundary.md) define the exact
contract and verified bootstrap.

The [M10 performance gate](../testing/m10-performance.md) additionally requires
a running Docker daemon. It records results under `.cache/performance` and
does not publish or deploy its temporary container image.

The [M10 restart and fault soak](../testing/m10-soak.md) requires POSIX process
signals. It writes only isolated temporary state and `.cache/soak`, and it does
not contact a configured Relay.

Authenticated model-host gates are intentionally separate because they need
credentials and can create bounded external model usage. They are not hidden
inside `npm run test:all`.

## Demo

The root demo command builds the TypeScript CLI and forwards the remaining
arguments to the recording-safe demo workspace:

```bash
npm run demo -- reset
npm run demo -- register deployer codex "Demo staging deploy"
npm run demo -- plan deployer "Acquire the staging deploy slot"
npm run demo -- show
```

Run `npm run demo -- <command>` without a command to print the complete command
list. Demo state stays under the selected demo workspace's `.demo_state`
directory and never contacts production resources.

## Command mapping from the Python repository

The TypeScript repository uses the following npm commands in place of the
Python repository's Make targets:

| Legacy command | Canonical command |
| --- | --- |
| `make install` | `npm ci` |
| `make test` | `npm run test:core` |
| `make test-python` | `npm run test:core` |
| `make docs-check` | `npm run check:docs` |
| `make public-check` | `npm run check:public` |
| `make release-source-check` | `npm run check:release:source` |
| `make web-install` | `npm ci` |
| `make web-build` | `npm run build:console` |
| `make web-e2e` | `npm run test:console` |
| `make video-install` | `npm ci` |
| `make video-check` | `npm run check:video` |
| `make marketing-assets` | `npm run render:poster` |
| `make check` | `npm run check` |
| `make test-all` | `npm run test:all` |
| `make demo` | `npm run demo -- <command>` |

`npm run check:entrypoints` validates this mapping, the canonical root script
values, and the absence of Makefiles, Python source files, Python shebangs, or
direct Make/Python package-script entry points.
