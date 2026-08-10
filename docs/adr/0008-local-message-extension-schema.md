# ADR 0008: Add Local Message Receipts Without Changing the Python Schema

- Status: Accepted for the Python 0.4/TypeScript coexistence window
- Date: 2026-08-06
- Roadmap: M3.6, M4.5, M4.7, M4.12, M5.4

## Context

The Python 0.4 local database has one `messages.acked_at` value. It cannot
represent a frozen broadcast audience or a separate acknowledgement from each
Agent. The Relay already has those semantics through message audience and
receipt state, and the TypeScript local implementation must provide the same
coordination guarantees without invalidating existing local databases.

The base local schema cannot be versioned in the usual way during coexistence.
Every Python `init_db()` call executes the version 1 schema and then replaces
`schema_meta.schema_version` with `1`. Changing that value or changing the
columns of a Python-owned table would make a valid database appear downgraded,
would change Python JSON rows produced by `SELECT *`, and would break exact
schema compatibility.

Python can also create or acknowledge messages while no TypeScript process is
running. A migration that only backfills rows when TypeScript starts would
therefore leave an open interval in which message delivery evidence is absent.

## Decision

1. Keep the Python-owned `schema_version` and every Python-owned table at
   version 1 with exactly the existing columns, defaults, and indexes.
2. Track additive TypeScript migrations in the independent
   `typescript_schema_version` key inside `schema_meta`. Python preserves
   unknown metadata keys when it resets `schema_version`.
3. Apply numbered, transactional, idempotent TypeScript migrations. Extension
   version 1 adds:
   - `message_policies(message_id, audience_policy, captured_at)`;
   - `message_audience(message_id, agent_id, delivered_at)`;
   - `message_receipts(message_id, agent_id, acked_at)`; and
   - indexes for Agent inbox and receipt reads.
4. Do not add foreign keys from extension tables. The Python schema permits
   messages whose sender or recipient is not present in `agents`, and the
   coexistence layer must preserve that behavior.
5. Install namespaced SQLite triggers on the Python-owned `messages` table.
   A message inserted by Python receives a policy and audience immediately,
   even when no TypeScript process is alive. A direct message targets its
   recipient. A legacy broadcast targets Agents registered by send time,
   excluding its sender, and is marked `legacy_registered_at_send` because
   Python cannot reconstruct an active-at-send heartbeat snapshot.
6. A TypeScript broadcast initially passes through the same insert trigger,
   then atomically replaces the legacy policy and audience with
   `active_agents_at_send`. Eligibility requires a non-offline Agent whose
   heartbeat is within that Agent's `stale_after_seconds`; the sender is
   excluded. Direct delivery remains durable even when the recipient is
   offline.
7. A TypeScript acknowledgement supplied with an Agent ID creates one
   idempotent receipt. The legacy `messages.acked_at` value is set only for a
   direct message or after every frozen broadcast recipient has acknowledged.
8. A Python acknowledgement, or a TypeScript acknowledgement without an Agent
   ID, retains Python's global semantics. The update trigger records receipts
   for every frozen recipient. This is intentionally less precise than the new
   command but prevents an old client from producing a message that appears
   acknowledged in Python and unread in TypeScript.
9. Reconcile all pre-migration rows once, in the same transaction that records
   `local_message_extensions_backfill_v1=complete` in `schema_meta`. A database
   without that marker receives the idempotent compatibility backfill; a
   database with the marker never rescans the historical
   `messages x agents` audience set during open, send, inbox, archive, or ACK.
   The persistent insert and ACK triggers maintain extension rows for later
   Python and TypeScript writes, including writes made while no TypeScript
   process is running. Startup checks both trigger names before recreating the
   extension schema; if either was absent, it forces one recovery backfill even
   when the marker exists, then returns to the marker fast path.
10. Preserve the legacy array returned by local inbox commands when no new
    pagination options are present. Paginated envelopes use frozen audience and
    per-Agent receipt state. Archive and receipt-summary access is additive.

## Invariants

- Python 0.4 can open, read, write, and acknowledge a migrated database.
- A subsequent Python `init_db()` leaves `typescript_schema_version`, extension
  tables, indexes, triggers, policies, audiences, and receipts intact.
- A TypeScript active-at-send broadcast never expands when an Agent registers
  later or comes back online.
- One Agent acknowledging a broadcast does not hide it from another eligible
  Agent.
- Reopening a completed database does not revisit historical audience rows.
  The one-time reconciliation never duplicates audience or receipt rows and
  never changes an active-at-send policy into a legacy policy.
- The Python schema fingerprint remains byte-for-byte equivalent at the table,
  column, default, index, and foreign-key level.

## Compatibility corrections

The legacy local inbox exposed every broadcast to every Agent forever. The
paginated TypeScript inbox instead exposes a broadcast only to its captured
audience. The unpaginated legacy array remains unchanged for old scripts and
for differential compatibility. Consumers that need truthful delivery and
receipt state must request the envelope.

The old local ACK command did not accept an Agent identity. It remains valid
and keeps global semantics. New Skills and runtime adapters must always pass
the current Agent ID so normal operation uses per-Agent receipts.

## Verification

The migration gate must prove all of the following against real SQLite files:

1. Forward migration from every frozen Python local fixture.
2. Idempotent reopen and interrupted-migration rollback.
3. Python initialization after migration without extension-state loss.
4. Python writes and ACKs while the TypeScript process is stopped.
5. TypeScript active, offline, stale, sender, and late-registration audience
   decisions.
6. Independent broadcast ACKs, all-acked aggregation, direct receipts, archive
   summaries, and unread filtering.
7. Alternating real Python 0.4 and TypeScript CLI processes against one database
   and filesystem Board.
8. A predecessor-red guard proving a completed compatibility backfill does not
   attempt another insert into the historical Cartesian audience, while later
   Python Agent, broadcast, and ACK writes still populate extension state
   through the persistent triggers.
9. A trigger-gap recovery case that drops both compatibility triggers, writes
   and acknowledges a Python broadcast, then proves the next TypeScript open
   recreates the triggers and repairs policy, audience, and receipt state once.

## Alternatives considered

### Increment the Python schema version

Rejected because Python immediately writes the value back to 1. The version
would no longer describe the physical schema and older TypeScript binaries
could make the wrong compatibility decision.

### Add `audience_policy` to `messages`

Rejected during coexistence because Python returns `SELECT *` rows directly.
The new column would silently change established local JSON output and the
frozen schema fingerprint.

### Reconcile only when TypeScript starts

Rejected because Python can send and ACK messages while TypeScript is not
running. Persistent triggers close that correctness gap.

### Require Agent IDs immediately and reject legacy ACKs

Rejected because it would break Python 0.4 and existing scripts. Compatibility
mode remains explicit for the declared conformance line and can be removed only
through a future compatibility-breaking ADR and major release.

## Rollback

Runtime rollback is non-destructive: stop using the TypeScript CLI and continue
with Python 0.4. Python ignores the extension metadata, tables, indexes, and
triggers while preserving them for a later TypeScript return.

Physical removal is optional and must be offline. Back up the database, drop
the two namespaced triggers, drop the three extension tables, and delete the
`typescript_schema_version` and `local_message_extensions_backfill_v1` keys.
This discards per-Agent receipt evidence that Python cannot represent, so
normal rollback leaves the extension state in place.
