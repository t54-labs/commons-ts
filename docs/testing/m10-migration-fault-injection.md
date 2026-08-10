# M10 migration fault injection

Milestone 10.5 proves that every SQLite startup migration is recoverable when
the process fails between any two SQL statements. The gate exercises the real
store open paths, real legacy files, and the production `better-sqlite3`
transaction behavior. It does not substitute a synthetic transaction or mock
database.

Run the bounded local gate with:

```bash
npm run test:gate:m10:migrations
```

## Statement boundary model

The migration runner executes static SQL scripts one complete SQLite statement
at a time. Its splitter preserves quoted values, line and block comments, and
entire `CREATE TRIGGER ... BEGIN ... END` bodies. After each successful
statement, the runner emits a monotonically numbered boundary. The test-only
fault injector throws at one selected boundary; because the callback runs
inside the store's `BEGIN IMMEDIATE` startup transaction, that statement and
all earlier migration statements must roll back together.

The injector is an explicit in-process option. It has no environment variable,
configuration file, CLI flag, HTTP route, or Relay control surface.

All five mutable SQLite startup paths use the same protocol:

| Store | Legacy or bootstrap shape | Boundaries |
| --- | --- | ---: |
| Local Commons state | Python local schema, message backfill marker, and two-event attribution chain | 36 |
| Relay state | Legacy Agent/message columns, receipts, Projects, canonical resources, and audit evidence | 48 |
| Remote subscription state | Unrelated sentinel state plus first initialization | 6 |
| Runtime-hook state | Schema v2 session state without lifecycle or lease tables | 9 |
| Runtime-wake state | Schema v1 state without tombstones, activations, or execution receipts | 11 |
| **Total** |  | **110** |

The Relay, subscription, runtime-hook, and runtime-wake fixtures retain
unrelated durable rows so a successful schema check alone cannot hide data
loss. The Relay fixture also drives both resource rename and resource merge
paths, direct and broadcast receipt reconstruction, an uncertain legacy
receipt marker, Agent attribution columns, and Project backfill.

## Assertions at every boundary

Each scenario first creates a private online SQLite backup generation and
verifies its manifest, digest, size, and integrity. For every discovered
boundary, the gate uses the production restore API to stage and atomically
publish that same generation, injects one failure, and requires:

1. the complete schema and every durable row to equal the pre-migration
   snapshot;
2. `PRAGMA integrity_check` to return `ok`;
3. the database and any surviving WAL/SHM files to remain mode `0600`;
4. the local audit hash chain, ordering, payloads, and event count to remain
   valid, while Relay audit rows remain byte-for-byte equivalent at the value
   level;
5. an immediate no-fault reopen to finish the migration and preserve all
   fixture data;
6. the verified manifest and immutable generation to remain unchanged and
   independently resolvable.

This is stronger than checking only the final migration marker. It detects
partial DDL, partial backfills, an advanced schema version with missing state,
resource rewrites without matching lease rewrites, and startup paths that
create additive tables outside the migration transaction.

## Recovery boundary

WAL selection, busy timeout, and file-permission hardening occur before the
transaction because they establish the safe SQLite runtime. Schema creation,
column changes, data backfills, canonical-resource rewrites, migration markers,
and schema-version writes are inside one immediate transaction. A failed open
closes the connection after reapplying private permissions; a later open can
retry the complete migration from the unchanged durable state.

Relay startup additionally serializes WAL selection and the complete migration
sequence through a separate private SQLite startup mutex. The mutex controls
cross-process ordering only; the Relay database's `BEGIN IMMEDIATE` transaction
remains the rollback boundary exercised by every injected statement failure.

The gate rehearses backup and restore locally. It does not publish a package,
touch the T54 production Relay, or authorize an external deployment.

Backup publication has a separate failure boundary from migration rollback.
ADR 0035 requires both stores to create a private same-directory temporary
database, verify and flush it, publish a new immutable generation, and only
then atomically advance a digest-bound manifest. Focused fault tests prove that
an interrupted publication keeps the previous manifest available, that stale
sidecars from an old generation cannot affect the current one, that restore
refuses a live destination, and that failed publication does not advance Relay
backup freshness.
