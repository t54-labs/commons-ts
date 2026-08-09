# CLI command manifest

The npm package carries a machine-readable snapshot of the frozen Python 0.4
`argparse` tree at `dist/cli/command-manifest.json`. Its source file is
`packages/agent-commons/src/cli/command-manifest.json`.

The snapshot is fixed to:

- distribution `agent-commons==0.4.0`;
- source commit `88fafd0063ecfb66eb8230ffeafa5cbefa2df353`;
- `commons/cli.py` SHA-256
  `a42972e16da1713fc0169655a572220734982efb8e2dda2273df8113e4605057`;
- parser entry point `commons.cli.build_parser`.

It contains 95 canonical leaf commands. Every row records the command path,
aliases, positional and optional arguments, parser action, required state,
`nargs`, default, choices, converter type, and parser-level defaults. The
`remote msg get` row records the Python `read` alias.

Intentional TypeScript additions are separate from the frozen rows and require
an ADR. The four complete subscription leaves live in
`typescript-command-manifest.json`; argument-level extensions remain in the
frozen manifest's extension ledger. They include Relay Console-token configuration from ADR 0006, durable
local inbox/archive/receipt arguments from ADR 0008, Cline/all Skill targets
from ADR 0016, adapter-provided runtime identity from ADR 0018, and opt-in E2E
`--isolated`/`--strict` flags from ADR 0019, plus durable subscription control
from ADR 0020 and opt-in `doctor --strict` failure semantics from ADR 0023.
Keeping extensions separate
prevents a new feature from silently rewriting the compatibility baseline.

`cli-command-manifest.test.ts` verifies row uniqueness, top-level ordering,
alias capture, argument invariants, and the exact extension list. The exact npm
tarball test verifies that the manifest is present after an isolated global
install. M6.12 differential tests consume these rows; they do not reconstruct
the command inventory from implementation code.

During the Python compatibility window, reproduce the baseline from an exact
checkout or archive of the recorded source commit:

```bash
COMMONS_PYTHON_SOURCE=/path/to/agent-commons-0.4.0 \
COMMONS_PYTHON_BIN=/path/to/commons-python-oracle/bin/python \
  npm run test:compat:cli-manifest --workspace agent-commons
```

`COMMONS_PYTHON_BIN` may select the matching interpreter. The verifier imports
the external `commons.cli.build_parser`, captures all rows, and requires an
exact structural match with the packaged JSON. It never writes into the Python
source tree.

Process-level differential tests additionally require `COMMONS_PYTHON_CLI` to
point to an isolated executable from the exact frozen 0.4.0 source and
`COMMONS_PYTHON_BIN` to its interpreter. The latter may be omitted only when a
`python` executable is adjacent to the CLI. The matrix checks `commons version
--json` and a deterministic digest of all 16 installed Python modules, then
fails if a user-level `pipx` upgrade, modified package, or PATH change replaces
the oracle.

Manifest-driven help coverage executes root, every frozen command group, all
95 canonical leaves, and the frozen `remote msg read` alias against both real
Python and compiled TypeScript processes. Both help flags and help after
ordinary positional arguments are covered. Source tests additionally exercise
global JSON placement and every TypeScript extension. The exact npm tarball
test executes root, all 30 effective groups, and all 101 effective leaf
spellings in ordinary, JSON-prefix, and JSON-suffix forms, including the
TypeScript `msg get` extension. Every layer checks exit status, stderr,
semantic usage tokens, and the absence of Commons state writes. The four
subscription leaves are `add`, `list`, `remove`, and `status`.

Ordinary parser-failure coverage also executes all 95 frozen canonical leaves
against real Python and compiled TypeScript processes. Each command receives a
safe unknown option, and the differential matrix compares exit status, stdout,
the normalized terminal parser error, and whether the command initialized
`COMMONS_HOME`. The exact npm tarball repeats the full row matrix from a
neutral working directory and requires every failure to stay side-effect free.
Targeted differential cases additionally cover options before positionals,
unique long-option abbreviations, and rejection of unknown short options. The
processes run with isolated home/XDG paths, stripped credentials, and bounded
timeouts. This matrix proves only those input forms and the observed
`COMMONS_HOME` boundary; successful command semantics and command-specific
external side effects remain a separate M6.12 matrix.

The local mixed-process matrix executes the final previously uncovered
ordinary rows in both directions: one runtime writes a `scope rule add`, the
other resolves it with `scope resolve`, then reads the writer's registered
Agent through `agent status`. Reversing writer and reader proves both Python
and TypeScript can execute the commands and consume the same durable state.

A mirrored lifecycle runs independently through each CLI and compares one
complete JSON object graph after normalizing generated IDs, timestamps, PIDs,
package versions, and canonical home paths. Task-list output is sorted by title
because its second-resolution timestamps can tie across runtimes; all other
array ordering remains part of the contract. It exercises all six local Agent
rows, all ten local task rows, and all three local plan rows, including every
intermediate and terminal task state, a two-version plan diff, and an explicit
post-unregister `offline` reread. This is successful differential output and
durable-state coverage rather than only shared-state readability.

The message/context lifecycle applies the same complete-output method to all
seven local message/inbox rows and all three local context rows. It verifies
direct and broadcast delivery, reply thread linkage, sender/recipient/task
relationships, ACK persistence, the top-level `inbox` alias, context publish
and request visibility, and secret redaction before comparing the two runtime
contracts. Raw IDs prove the direct, broadcast, reply, context, sender,
recipient, task, and thread relationships before normalization. Message
collections must remain newest-first. The fixture separates writes across
clock seconds so ordering is observable; only records that still have exactly
equal timestamps are sorted by stable type/body keys.

The lease/resource lifecycle mirrors all seven local lease rows and all three
resource rows. It verifies alias canonicalization, list/active/conflict read
models, a real TTL extension, fenced release, a second holder at fencing epoch
two, force-release persistence, and the final resource history. The two lease
generations are written in separate clock seconds so their public ordering is
also compared.

The artifact/audit/export lifecycle mirrors all three artifact rows, all four
audit rows, and both export rows. It verifies deterministic artifact hashes,
stored redaction and visibility downgrade, list/show identity, newest-first
audit views, cross-runtime chain verification, task/resource filtering, and
the complete Markdown reports. Embedded generated IDs, paths, and ISO
timestamps are normalized in report strings; event sequence, type, ordering,
and content remain part of the comparison.

Daemon compatibility starts each runtime's daemon in turn while the other CLI
executes `status`, `up`, and `stop`. Both CLIs now also read the exact same
bounded `daemon logs` response before shutdown. Together with each runtime
executing `start`, this closes successful mixed-process coverage for `up` and
all four daemon leaves.

The guarded-command lifecycle mirrors `run`, all four operational wrappers,
and `browser claim` under isolated local scope. Each wrapper executes a fixed
Node child instead of a real deployment, migration, push, or restart, while
the contract retains canonical resource, lease mode, child stdout/stderr/exit,
unique operation/lease relationships, browser fencing, resource-scoped audit
events, newest-first history, and durable `released` states after automatic or
manual release.

The remote lifecycle executes all 19 frozen `remote` leaves against four real
process pairings: Python and TypeScript clients each talk to Python and
TypeScript Relays. It covers configuration/status, Agent registration/list/
heartbeat, direct and broadcast messaging, both inbox spellings, get/ACK,
task create/update/list/show, and fenced lease acquire/list/renew/release.
Before normalizing random IDs, timestamps, ports, and package versions, the
test proves raw cross-object relationships and newest-first ordering. It then
shape-checks and retains lifecycle fields while normalizing only dynamic time/
epoch values, ports, generated IDs, versions, and bounded timing metrics before
comparing the complete remaining JSON graph and selected durable SQLite rows.
TypeScript Relay `durable_events` and `sse_events` feature flags are asserted
separately as intentional extensions rather than silently treated as Python
0.4 output. Every CLI child and both Relay shutdown phases have explicit
timeouts.

Human-output compatibility is centralized rather than duplicated per command.
The renderer matches Python's status, inbox-envelope, conflict, and `ok`
formats, then falls back to stable sorted JSON. Real Python and TypeScript
processes compare the public status and conflict output byte-for-byte, and the
exact npm tarball repeats those checks after isolated installation.

No production module loads Python code. Python remains an external oracle only
during the migration support window.
