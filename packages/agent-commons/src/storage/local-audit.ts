import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import {canonicalLocalResourceId, hashAuditEvent} from "../core/index.js";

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
  error: "event_hash mismatch" | "payload invalid" | "prev_hash mismatch";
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
      let expectedPrevious = "0".repeat(64);
      for (const row of rows) {
        if (row.prev_hash !== expectedPrevious) {
          errors.push({event_id: row.event_id, error: "prev_hash mismatch"});
        }
        let payload: unknown;
        try {
          payload = JSON.parse(row.payload) as unknown;
        } catch {
          errors.push({event_id: row.event_id, error: "payload invalid"});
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
        }
        expectedPrevious = row.event_hash;
      }
      return {ok: errors.length === 0, checked: rows.length, errors};
    },
  };
}
