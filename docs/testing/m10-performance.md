# M10 performance budgets

## Purpose

The M10.7 gate measures the TypeScript CLI and Relay against explicit absolute
budgets and the frozen Python 0.4 baseline. It also assembles the same
provenance-bound self-hosting context used by operators and installs the
retained, verified npm release candidate into the non-root Relay container. The
gate fails on a dirty worktree, source/candidate identity mismatch, checksum
mismatch, non-reproducible Console bytes, missing oracle, missing Docker daemon,
command error, container mismatch, or budget violation.

Run it from the repository root with Node.js 24.14.0, npm 11.19.0, Docker, and
the verified Python oracle:

```bash
RC_DIRECTORY="$(mktemp -d "${TMPDIR:-/tmp}/agent-commons-rc.XXXXXX")"
npm run check:release:candidate \
  --workspace @agent-commons/repository-tools -- \
  --output-dir "$RC_DIRECTORY" --json
COMMONS_PYTHON_CLI=/path/to/frozen/oracle/bin/commons \
COMMONS_RELEASE_CANDIDATE_TARBALL="$RC_DIRECTORY/agent-commons-0.5.0-alpha.0.tgz" \
  npm run test:gate:m10:performance
```

The machine-readable report is written atomically to
`.cache/performance/m10-performance-report.json`. Schema version 2 records the
clean Git commit and tree, lockfile SHA-256, retained candidate identity and
SHA-256, pinned base image, and resulting Docker image ID. The cache is local
and is not itself a release artifact.

## Workload

The runner exercises:

- 21 measured process launches per common CLI command after three warmups for
  both TypeScript and Python;
- five real Relay startups for each implementation;
- one SQLite Project containing 500 Agents, 200 tasks, 100 active leases, and
  1,000 broadcasts with immutable receipts for all registered Agents;
- direct and authenticated HTTP Console overview, Project summary, 100-Agent,
  and 100-broadcast queries against copies of that same database;
- 24 authenticated SSE subscribers receiving one new durable event;
- 24 concurrent broadcast writes while Node's event-loop delay histogram is
  active;
- process RSS growth and final SQLite size; and
- the retained release-candidate tarball, verified against `SHA256SUMS` and
  `RELEASE-CANDIDATE.json`, combined with an independently rebuilt and sealed
  Console artifact through `deploy/self-hosting/prepare-context.mjs`, then
  installed from that exact context into the pinned Node 24 slim image,
  followed by image-size, image-ID, non-root-user, and `commons version --json`
  checks.

TypeScript and Python external Relays receive independent byte copies of the
closed fixture database. This prevents one implementation's startup writes
from changing the other's input.

## Statistical model

Absolute budgets use p95 for user-visible latency and p99 or maximum for event
loop and SSE tail behavior. Cross-language ratios use p50 because process
scheduling noise affects the two runtimes independently; absolute p95 budgets
still reject TypeScript tail regressions. Twenty-one CLI samples ensure p95 is
not merely the single maximum observation.

Network transfer for the pinned base image is recorded separately from the
container build budget. The image content is fixed by manifest digest, while
registry throughput is infrastructure noise rather than Commons build work.

## Budgets

| Boundary | Budget |
| --- | ---: |
| TypeScript CLI startup p95 | 600 ms |
| TypeScript CLI read p95 | 800 ms |
| TypeScript CLI write p95 | 1,000 ms |
| TypeScript/Python CLI p50 ratio | 4.5x |
| TypeScript Relay startup p95 | 2,500 ms |
| TypeScript/Python Relay startup p50 ratio | 5x |
| Console query p95 | 250 ms |
| TypeScript/Python Console p50 ratio | 4x |
| 24-subscriber SSE fanout p95 / maximum | 300 / 750 ms |
| Concurrent message HTTP p95 | 1,000 ms |
| Event-loop p99 / maximum | 250 / 500 ms |
| Relay RSS absolute / growth | 1,024 / 640 MiB |
| SQLite database | 384 MiB |
| Container image | 384 MiB |
| Warm exact-tarball container build | 300 seconds |

## Historical diagnostic baseline

The 2026-08-09 diagnostic run used macOS arm64, Node.js 24.14.0, Docker 28.3.2,
and the frozen Python 0.4 oracle. It predates schema version 2 source and
candidate binding, so it is useful for budget calibration but is not accepted
release-candidate evidence. Representative results were:

| Measurement | Result |
| --- | ---: |
| TypeScript CLI startup p95 | 509 ms |
| Highest TypeScript CLI read p95 | 351 ms |
| Highest TypeScript CLI write p95 | 487 ms |
| Highest TypeScript/Python CLI p50 ratio | 3.53x |
| TypeScript Relay startup p95 | 428 ms |
| Highest TypeScript Console HTTP p95 | 7.3 ms |
| 24-subscriber SSE fanout p95 | 22.5 ms |
| Concurrent message HTTP p95 | 524 ms |
| Event-loop p99 / maximum | 42 / 42 ms |
| Relay RSS absolute / growth | 216 / 114 MiB |
| SQLite database | 95 MiB |
| npm tarball / container image | 0.59 / 276 MiB |
| Warm container build | 4.8 seconds |

These measurements describe one accepted environment; the budgets are the
portable release criteria. ADR 0029 records the fair HTTP mutation scheduler
introduced after the first fixture produced a 602-millisecond event-loop
stall.

## Test boundary

The gate uses loopback networking, temporary Commons homes, temporary SQLite
databases, and temporary image tags. It removes child Relays, files, and images
on success or failure. It does not contact a configured team Relay, publish an
npm package or container, deploy production, or mutate user state.

This gate measures bounded load and artifact size. Restart, database
contention, network partition, clock-change, and process sleep/wake behavior
belong to the [M10.8 restart and fault soak](m10-soak.md).
