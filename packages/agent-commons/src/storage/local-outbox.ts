import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import {hashAuditEvent, utcTimestamp} from "../core/index.js";
import type {LocalStatus} from "./local-store.js";

export interface LocalBoardStateSnapshot {
  cursor: number;
  pendingCount: number;
  agents: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
  plans: Array<Record<string, unknown>>;
  messages: Array<Record<string, unknown>>;
  leases: Array<Record<string, unknown>>;
  auditEvents: Array<Record<string, unknown>>;
  status: LocalStatus;
}

export interface LocalOutboxState {
  cursor: number;
  latest_event_id: number;
  pending_count: number;
}

export interface LocalOutboxOperations {
  outboxState(): LocalOutboxState;
  reconcileOutbox(
    version: string,
    synchronize: (snapshot: LocalBoardStateSnapshot) => void,
  ): {snapshot: LocalBoardStateSnapshot; delivered: number};
}

interface OutboxAggregate {
  latest_event_id: number;
  first_pending_event_id: number | null;
  pending_count: number;
}

function safeEventId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CommonsError("event cursor must be a non-negative safe integer", {
      code: "invalid_event_cursor",
      details: {event_id: value},
    });
  }
  return value;
}

function records(rows: unknown[]): Array<Record<string, unknown>> {
  return rows.map((row) => ({...(row as Record<string, unknown>)}));
}

function messages(rows: unknown[]): Array<Record<string, unknown>> {
  return records(rows).map((message) => ({...message, untrusted: true}));
}

function auditEvents(rows: unknown[]): Array<Record<string, unknown>> {
  let expectedPrevious = "0".repeat(64);
  return records(rows).map((row) => {
    const eventId = safeEventId(Number(row["event_id"]));
    if (row["prev_hash"] !== expectedPrevious) {
      throw new CommonsError(`audit chain verification failed at event ${String(eventId)}`, {
        code: "audit_integrity_failed",
        details: {event_id: eventId, error: "prev_hash mismatch"},
        remediation: "Run commons audit verify and restore the damaged audit chain before Board sync.",
      });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(String(row["payload"]));
    } catch {
      throw new CommonsError(`invalid audit payload for event ${String(eventId)}`, {
        code: "invalid_audit_payload",
        details: {event_id: eventId},
        remediation: "Run commons audit verify and restore the damaged audit row before Board sync.",
      });
    }
    const expectedHash = hashAuditEvent(
      expectedPrevious,
      String(row["event_type"]),
      payload,
      String(row["created_at"]),
    );
    if (row["event_hash"] !== expectedHash) {
      throw new CommonsError(`audit chain verification failed at event ${String(eventId)}`, {
        code: "audit_integrity_failed",
        details: {event_id: eventId, error: "event_hash mismatch"},
        remediation: "Run commons audit verify and restore the damaged audit chain before Board sync.",
      });
    }
    expectedPrevious = expectedHash;
    return {
      event_id: eventId,
      event_type: row["event_type"],
      actor_agent_id: row["actor_agent_id"],
      task_id: row["task_id"],
      resource_id: row["resource_id"],
      payload,
      created_at: row["created_at"],
      event_hash: row["event_hash"],
    };
  });
}

function outboxAggregate(database: Database.Database): OutboxAggregate {
  return database
    .prepare(
      `SELECT
         COALESCE(MAX(event_id), 0) AS latest_event_id,
         MIN(CASE WHEN delivered_at IS NULL THEN event_id END) AS first_pending_event_id,
         SUM(CASE WHEN delivered_at IS NULL THEN 1 ELSE 0 END) AS pending_count
       FROM event_outbox`,
    )
    .get() as OutboxAggregate;
}

function stateFromAggregate(aggregate: OutboxAggregate): LocalOutboxState {
  const latestEventId = safeEventId(Number(aggregate.latest_event_id));
  const firstPending =
    aggregate.first_pending_event_id === null
      ? null
      : safeEventId(Number(aggregate.first_pending_event_id));
  const pendingCount = Number(aggregate.pending_count);
  if (!Number.isSafeInteger(pendingCount) || pendingCount < 0) {
    throw new CommonsError("event outbox returned an invalid pending count", {
      code: "invalid_outbox_state",
      details: {pending_count: aggregate.pending_count},
    });
  }
  return {
    cursor: firstPending === null ? latestEventId : Math.max(0, firstPending - 1),
    latest_event_id: latestEventId,
    pending_count: pendingCount,
  };
}

export function createLocalOutboxOperations(database: Database.Database): LocalOutboxOperations {
  function readSnapshot(version: string): LocalBoardStateSnapshot {
    const agents = records(database.prepare("SELECT * FROM agents ORDER BY registered_at").all());
    const tasks = records(database.prepare("SELECT * FROM tasks ORDER BY created_at").all());
    const plans = records(database.prepare("SELECT * FROM plans ORDER BY task_id, version").all());
    const allMessages = messages(database.prepare("SELECT * FROM messages ORDER BY created_at").all());
    const leases = records(database.prepare("SELECT * FROM leases ORDER BY acquired_at").all());
    const auditRows = database.prepare("SELECT * FROM audit_events ORDER BY event_id").all();
    const events = auditEvents(auditRows);
    const aggregate = outboxAggregate(database);
    const outbox = stateFromAggregate(aggregate);
    return {
      cursor: outbox.latest_event_id,
      pendingCount: outbox.pending_count,
      agents,
      tasks,
      plans,
      messages: allMessages,
      leases,
      auditEvents: events,
      status: {
        version,
        agents: records(
          database.prepare("SELECT * FROM agents ORDER BY heartbeat_at DESC").all(),
        ) as unknown as LocalStatus["agents"],
        tasks: records(
          database.prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 10").all(),
        ),
        active_leases: records(
          database
            .prepare("SELECT * FROM leases WHERE state = 'active' ORDER BY acquired_at DESC")
            .all(),
        ),
        unread_messages: messages(
          database
            .prepare(
              "SELECT * FROM messages WHERE acked_at IS NULL ORDER BY created_at DESC LIMIT 10",
            )
            .all(),
        ),
        recent_events: records(
          database.prepare("SELECT * FROM audit_events ORDER BY event_id DESC LIMIT 10").all(),
        ),
      },
    };
  }
  const reconcile = database.transaction(
    (
      version: string,
      synchronize: (snapshot: LocalBoardStateSnapshot) => void,
    ) => {
      const snapshot = readSnapshot(version);
      synchronize(snapshot);
      const deliveredAt = utcTimestamp();
      const delivered = database
        .prepare(
          `UPDATE event_outbox
           SET delivered_at = ?
           WHERE event_id <= ? AND delivered_at IS NULL`,
        )
        .run(deliveredAt, safeEventId(snapshot.cursor)).changes;
      return {snapshot, delivered};
    },
  );

  return {
    outboxState: () => stateFromAggregate(outboxAggregate(database)),
    reconcileOutbox: (version, synchronize) => reconcile.immediate(version, synchronize),
  };
}
