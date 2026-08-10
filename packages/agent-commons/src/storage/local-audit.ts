import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson, canonicalLocalResourceId, hashAuditEvent} from "../core/index.js";
import type {MigrationStatementRunner} from "./migration-runner.js";

const LOCAL_AUDIT_ATTRIBUTION_MARKER = "local_audit_attribution_chain_v1";
const LOCAL_AUDIT_ATTRIBUTION_HEAD = "local_audit_attribution_head_v1";
const LOCAL_AUDIT_ATTRIBUTION_EVENT_TYPE = "local.audit.attribution.v1";
const AUDIT_GENESIS = "0".repeat(64);

interface LocalAuditAttributionRecord {
  event_id: number;
  prev_hash: string;
  event_hash: string;
}

interface LocalAuditAttributionHead {
  event_id: number;
  event_hash: string;
}

export interface LocalAuditRecord {
  event_id: number;
  event_type: string;
  actor_agent_id: string | null;
  task_id: string | null;
  resource_id: string | null;
  payload: string;
  prev_hash: string;
  event_hash: string;
  created_at: string;
}

export interface LocalAuditVerificationError {
  event_id: number;
  error:
    | "attribution chain invalid"
    | "attribution hash mismatch"
    | "attribution missing"
    | "attribution prev_hash mismatch"
    | "event_hash mismatch"
    | "payload invalid"
    | "prev_hash mismatch";
}

export interface LocalAuditVerificationResult {
  ok: boolean;
  checked: number;
  errors: LocalAuditVerificationError[];
}

export interface LocalAuditOperations {
  auditRecent(limit?: number): LocalAuditRecord[];
  auditTask(taskId: string, limit?: number): LocalAuditRecord[];
  auditResource(resourceId: string, limit?: number): LocalAuditRecord[];
  verifyAudit(): LocalAuditVerificationResult;
}

function auditLimit(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new CommonsError("invalid audit limit", {
      code: "invalid_limit",
      details: {limit: value},
    });
  }
  return value;
}

function auditRecord(value: unknown): LocalAuditRecord {
  return {...(value as LocalAuditRecord)};
}

function attributionHash(previousHash: string, row: LocalAuditRecord): string {
  return hashAuditEvent(
    previousHash,
    LOCAL_AUDIT_ATTRIBUTION_EVENT_TYPE,
    {
      event_id: row.event_id,
      event_type: row.event_type,
      actor_agent_id: row.actor_agent_id,
      task_id: row.task_id,
      resource_id: row.resource_id,
      payload_json: row.payload,
      legacy_prev_hash: row.prev_hash,
      legacy_event_hash: row.event_hash,
    },
    row.created_at,
  );
}

function invalidAttribution(message: string, eventId = 0): never {
  throw new CommonsError(message, {
    code: "local_audit_attribution_invalid",
    details: {event_id: eventId},
    remediation: "Restore a verified local Commons backup before continuing.",
  });
}

function readAttributionHead(database: Database.Database): LocalAuditAttributionHead | null {
  const raw = database
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .pluck()
    .get(LOCAL_AUDIT_ATTRIBUTION_HEAD);
  if (raw === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(String(raw));
  } catch {
    return invalidAttribution("local audit attribution head is invalid JSON");
  }
  if (
    value === null
    || typeof value !== "object"
    || !Number.isSafeInteger((value as {event_id?: unknown}).event_id)
    || Number((value as {event_id?: unknown}).event_id) < 0
    || typeof (value as {event_hash?: unknown}).event_hash !== "string"
    || !/^[0-9a-f]{64}$/u.test(String((value as {event_hash?: unknown}).event_hash))
  ) {
    return invalidAttribution("local audit attribution head has an invalid shape");
  }
  return value as LocalAuditAttributionHead;
}

function writeAttributionHead(
  database: Database.Database,
  head: LocalAuditAttributionHead,
): void {
  database
    .prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES(?, ?)")
    .run(LOCAL_AUDIT_ATTRIBUTION_HEAD, canonicalJson(head));
}

function appendAttributionTail(
  database: Database.Database,
  head: LocalAuditAttributionHead,
  migration?: MigrationStatementRunner,
): LocalAuditAttributionHead {
  const rows = database
    .prepare("SELECT * FROM audit_events WHERE event_id > ? ORDER BY event_id")
    .all(head.event_id) as LocalAuditRecord[];
  let previousHash = head.event_hash;
  let latest = head;
  const insert = database.prepare(
    `INSERT INTO audit_event_attributions(event_id, prev_hash, event_hash)
     VALUES(?, ?, ?)`,
  );
  for (const row of rows) {
    const eventHash = attributionHash(previousHash, row);
    const write = (): void => {
      insert.run(row.event_id, previousHash, eventHash);
    };
    if (migration) migration.run(`audit-attribution.event-${String(row.event_id)}`, write);
    else write();
    previousHash = eventHash;
    latest = {event_id: row.event_id, event_hash: eventHash};
  }
  if (latest.event_id !== head.event_id) {
    const write = (): void => writeAttributionHead(database, latest);
    if (migration) migration.run("audit-attribution.head", write);
    else write();
  }
  return latest;
}

export function reconcileLocalAuditAttributions(
  database: Database.Database,
  migration?: MigrationStatementRunner,
): void {
  const marker = database
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .pluck()
    .get(LOCAL_AUDIT_ATTRIBUTION_MARKER);
  const head = readAttributionHead(database);
  const attributionRows = database
    .prepare("SELECT * FROM audit_event_attributions ORDER BY event_id")
    .all() as LocalAuditAttributionRecord[];
  const auditRows = database
    .prepare("SELECT * FROM audit_events ORDER BY event_id")
    .all() as LocalAuditRecord[];

  if (marker === undefined) {
    if (head !== null || attributionRows.length > 0) {
      return invalidAttribution("local audit attribution metadata is incomplete");
    }
    const nextHead = appendAttributionTail(
      database,
      {event_id: 0, event_hash: AUDIT_GENESIS},
      migration,
    );
    if (nextHead.event_id === 0) {
      const write = (): void => writeAttributionHead(database, nextHead);
      if (migration) migration.run("audit-attribution.head", write);
      else write();
    }
    const writeMarker = (): void => {
      database
        .prepare("INSERT INTO schema_meta(key, value) VALUES(?, 'complete')")
        .run(LOCAL_AUDIT_ATTRIBUTION_MARKER);
    };
    if (migration) migration.run("audit-attribution.marker", writeMarker);
    else writeMarker();
    return;
  }
  if (marker !== "complete" || head === null) {
    return invalidAttribution("local audit attribution marker or head is invalid");
  }

  const attributionByEvent = new Map(attributionRows.map((row) => [row.event_id, row]));
  let previousHash = AUDIT_GENESIS;
  let observedHead = head.event_id === 0;
  for (const row of auditRows) {
    if (row.event_id > head.event_id) break;
    const attribution = attributionByEvent.get(row.event_id);
    if (!attribution) {
      return invalidAttribution("local audit attribution is missing", row.event_id);
    }
    const expectedHash = attributionHash(previousHash, row);
    if (attribution.prev_hash !== previousHash || attribution.event_hash !== expectedHash) {
      return invalidAttribution("local audit attribution chain is invalid", row.event_id);
    }
    previousHash = attribution.event_hash;
    if (row.event_id === head.event_id) observedHead = true;
  }
  if (!observedHead || previousHash !== head.event_hash) {
    return invalidAttribution("local audit attribution head does not match history", head.event_id);
  }
  const auditedEventIds = new Set(auditRows.map((row) => row.event_id));
  for (const attribution of attributionRows) {
    if (attribution.event_id > head.event_id || !auditedEventIds.has(attribution.event_id)) {
      return invalidAttribution("local audit attribution has no matching event", attribution.event_id);
    }
  }
  appendAttributionTail(database, head, migration);
}

export function appendLocalAuditAttributionTail(database: Database.Database): void {
  const marker = database
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .pluck()
    .get(LOCAL_AUDIT_ATTRIBUTION_MARKER);
  const head = readAttributionHead(database);
  if (marker !== "complete" || head === null) {
    return invalidAttribution("local audit attribution chain is unavailable");
  }
  appendAttributionTail(database, head);
}

function attributionVerificationErrors(
  database: Database.Database,
  rows: readonly LocalAuditRecord[],
): LocalAuditVerificationError[] {
  const marker = database
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .pluck()
    .get(LOCAL_AUDIT_ATTRIBUTION_MARKER);
  const head = readAttributionHead(database);
  if (marker !== "complete" || head === null) {
    return [{event_id: 0, error: "attribution chain invalid"}];
  }
  const attributions = database
    .prepare("SELECT * FROM audit_event_attributions ORDER BY event_id")
    .all() as LocalAuditAttributionRecord[];
  const byEvent = new Map(attributions.map((row) => [row.event_id, row]));
  const errors: LocalAuditVerificationError[] = [];
  let previousHash = AUDIT_GENESIS;
  let latestEventId = 0;
  for (const row of rows) {
    const attribution = byEvent.get(row.event_id);
    if (!attribution) {
      errors.push({event_id: row.event_id, error: "attribution missing"});
      continue;
    }
    if (attribution.prev_hash !== previousHash) {
      errors.push({event_id: row.event_id, error: "attribution prev_hash mismatch"});
    }
    const expectedHash = attributionHash(previousHash, row);
    if (attribution.event_hash !== expectedHash) {
      errors.push({event_id: row.event_id, error: "attribution hash mismatch"});
    }
    previousHash = attribution.event_hash;
    latestEventId = row.event_id;
  }
  if (
    attributions.length !== rows.length
    || head.event_id !== latestEventId
    || head.event_hash !== previousHash
  ) {
    errors.push({event_id: head.event_id, error: "attribution chain invalid"});
  }
  return errors;
}

function resourceAuditQuery(
  database: Database.Database,
  resourceId: string,
  limit: number,
): LocalAuditRecord[] {
  const normalized = canonicalLocalResourceId(resourceId);
  const alias = database
    .prepare("SELECT canonical_id FROM resource_aliases WHERE alias = ?")
    .get(normalized) as {canonical_id: string} | undefined;
  const canonical = alias?.canonical_id ?? normalized;
  const aliases = database
    .prepare("SELECT alias FROM resource_aliases WHERE canonical_id = ? ORDER BY alias")
    .pluck()
    .all(canonical) as string[];
  const names = [...new Set([canonical, normalized, ...aliases])];
  const resourcePlaceholders = names.map(() => "?").join(", ");
  const payloadPredicates = names.map(() => "payload LIKE ?").join(" OR ");
  return (
    database
      .prepare(
        `SELECT * FROM audit_events
         WHERE lower(resource_id) IN (${resourcePlaceholders})
            OR ${payloadPredicates}
         ORDER BY event_id DESC
         LIMIT ?`,
      )
      .all(
        ...names,
        ...names.map((name) => `%${name}%`),
        auditLimit(limit),
      ) as LocalAuditRecord[]
  ).map(auditRecord);
}

export function createLocalAuditOperations(database: Database.Database): LocalAuditOperations {
  return {
    auditRecent: (limit = 50) =>
      (
        database
          .prepare("SELECT * FROM audit_events ORDER BY event_id DESC LIMIT ?")
          .all(auditLimit(limit)) as LocalAuditRecord[]
      ).map(auditRecord),
    auditTask: (taskId, limit = 100) =>
      (
        database
          .prepare(
            "SELECT * FROM audit_events WHERE task_id = ? ORDER BY event_id DESC LIMIT ?",
          )
          .all(taskId, auditLimit(limit)) as LocalAuditRecord[]
      ).map(auditRecord),
    auditResource: (resourceId, limit = 100) =>
      resourceAuditQuery(database, resourceId, limit),
    verifyAudit: () => {
      const rows = database
        .prepare("SELECT * FROM audit_events ORDER BY event_id")
        .all() as LocalAuditRecord[];
      const errors: LocalAuditVerificationError[] = [];
      const legacyErrorEvents = new Set<number>();
      let expectedPrevious = "0".repeat(64);
      for (const row of rows) {
        if (row.prev_hash !== expectedPrevious) {
          errors.push({event_id: row.event_id, error: "prev_hash mismatch"});
          legacyErrorEvents.add(row.event_id);
        }
        let payload: unknown;
        try {
          payload = JSON.parse(row.payload) as unknown;
        } catch {
          errors.push({event_id: row.event_id, error: "payload invalid"});
          legacyErrorEvents.add(row.event_id);
          expectedPrevious = row.event_hash;
          continue;
        }
        const expectedHash = hashAuditEvent(
          expectedPrevious,
          row.event_type,
          payload,
          row.created_at,
        );
        if (row.event_hash !== expectedHash) {
          errors.push({event_id: row.event_id, error: "event_hash mismatch"});
          legacyErrorEvents.add(row.event_id);
        }
        expectedPrevious = row.event_hash;
      }
      errors.push(
        ...attributionVerificationErrors(database, rows).filter(
          (error) => error.event_id === 0 || !legacyErrorEvents.has(error.event_id),
        ),
      );
      return {ok: errors.length === 0, checked: rows.length, errors};
    },
  };
}
