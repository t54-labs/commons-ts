import Database from "better-sqlite3";
import {chmodSync, mkdirSync} from "node:fs";
import {dirname} from "node:path";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {RelayError} from "../contracts/index.js";
import {canonicalResourceId, utcTimestamp} from "../core/index.js";
import type {DateFactory} from "../core/index.js";
import {RELAY_SCHEMA} from "./relay-schema.js";

export interface OpenRelayStoreOptions {
  paths: CommonsPaths;
  databasePath?: string;
  now?: DateFactory;
  nowSeconds?: () => number;
}

export interface RelayStore {
  readonly path: string;
  journalMode(): string;
  foreignKeysEnabled(): boolean;
  busyTimeoutMilliseconds(): number;
  integrityCheck(): string;
  backup(destination: string): Promise<void>;
  close(): void;
}

interface ColumnRow {
  name: string;
}

interface ResourceRow {
  project_id: string;
  canonical_id: string;
  fencing_epoch: number;
}

interface LeaseRow {
  lease_id: string;
  expires_at: number;
}

function setPrivateFileMode(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
}

function columns(database: Database.Database, table: string): Set<string> {
  return new Set(
    (database.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as ColumnRow[]).map(
      (column) => column.name,
    ),
  );
}

function ensureAgentColumns(database: Database.Database): void {
  const existing = columns(database, "agents");
  const additions: Array<[string, string]> = [
    ["handle", "TEXT"],
    ["contact_code", "TEXT"],
    ["user_name", "TEXT"],
    ["user_slug", "TEXT"],
    ["host", "TEXT"],
  ];
  for (const [name, type] of additions) {
    if (!existing.has(name)) database.exec(`ALTER TABLE agents ADD COLUMN ${name} ${type}`);
  }
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_handle
      ON agents(project_id, handle)
      WHERE handle IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_contact_code
      ON agents(project_id, contact_code)
      WHERE contact_code IS NOT NULL;
  `);
}

function ensureMessageColumns(database: Database.Database): void {
  const existing = columns(database, "messages");
  const addedAudiencePolicy = !existing.has("audience_policy");
  if (addedAudiencePolicy) {
    database.exec(
      "ALTER TABLE messages ADD COLUMN audience_policy TEXT NOT NULL DEFAULT 'legacy_registered_at_send'",
    );
  }
  database
    .prepare(
      `UPDATE messages
       SET audience_policy = CASE
         WHEN recipient_agent_id IS NULL THEN 'legacy_registered_at_send'
         ELSE 'direct_recipient'
       END
       WHERE ? OR audience_policy IS NULL OR audience_policy = ''`,
    )
    .run(addedAudiencePolicy ? 1 : 0);
}

function humanizeProjectId(projectId: string): string {
  const words = projectId.replaceAll(/[-_]+/g, " ").trim().split(/\s+/u).filter(Boolean);
  const display = words
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1).toLowerCase()}`)
    .join(" ");
  return display || projectId;
}

function ensureProjects(database: Database.Database, now: DateFactory): void {
  const projectIds = new Set<string>();
  for (const table of ["agents", "messages", "resources", "leases", "audit_events", "tasks"]) {
    const rows = database
      .prepare(`SELECT DISTINCT project_id FROM ${table} WHERE project_id IS NOT NULL`)
      .pluck()
      .all() as string[];
    for (const projectId of rows) if (projectId) projectIds.add(projectId);
  }
  const timestamps = database.prepare(
    `SELECT registered_at AS value FROM agents WHERE project_id = ?
     UNION ALL SELECT created_at FROM messages WHERE project_id = ?
     UNION ALL SELECT created_at FROM audit_events WHERE project_id = ?
     UNION ALL SELECT created_at FROM tasks WHERE project_id = ?`,
  );
  const upsert = database.prepare(
    `INSERT INTO projects(project_id, display_name, created_at, updated_at, last_activity_at)
     VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET
       last_activity_at = CASE
         WHEN excluded.last_activity_at > projects.last_activity_at THEN excluded.last_activity_at
         ELSE projects.last_activity_at
       END`,
  );
  for (const projectId of projectIds) {
    const values = (
      timestamps.all(projectId, projectId, projectId, projectId) as Array<{value: string | null}>
    )
      .map((row) => row.value)
      .filter((value): value is string => Boolean(value));
    const createdAt = values.length > 0 ? values.toSorted()[0]! : utcTimestamp(now);
    const lastActivityAt = values.length > 0 ? values.toSorted().at(-1)! : createdAt;
    upsert.run(
      projectId,
      humanizeProjectId(projectId),
      createdAt,
      lastActivityAt,
      lastActivityAt,
    );
  }
}

function markerExists(database: Database.Database, key: string): boolean {
  return Boolean(database.prepare("SELECT 1 FROM relay_meta WHERE key = ?").pluck().get(key));
}

function ensureMessageAudience(database: Database.Database, now: DateFactory): void {
  const marker = "message_audience_backfill_v1";
  if (markerExists(database, marker)) return;
  database.exec(`
    INSERT OR IGNORE INTO message_audience(message_id, agent_id, delivered_at)
    SELECT message_id, recipient_agent_id, created_at
    FROM messages
    WHERE recipient_agent_id IS NOT NULL;

    INSERT OR IGNORE INTO message_audience(message_id, agent_id, delivered_at)
    SELECT m.message_id, a.agent_id, m.created_at
    FROM messages AS m
    JOIN agents AS a
      ON a.project_id = m.project_id
     AND a.registered_at <= m.created_at
     AND a.agent_id != COALESCE(m.sender_agent_id, '')
    WHERE m.recipient_agent_id IS NULL;
  `);
  database.prepare("INSERT INTO relay_meta(key, value) VALUES(?, ?)").run(marker, utcTimestamp(now));
}

function ensureMessageReceipts(database: Database.Database, now: DateFactory): void {
  const marker = "message_receipts_backfill_v2";
  if (markerExists(database, marker)) return;
  database.exec(`
    INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at)
    SELECT message_id, recipient_agent_id, acked_at
    FROM messages
    WHERE recipient_agent_id IS NOT NULL AND acked_at IS NOT NULL;
  `);
  let uncertainBroadcasts = 0;
  const broadcasts = database
    .prepare(
      "SELECT message_id, project_id, acked_at FROM messages WHERE recipient_agent_id IS NULL AND acked_at IS NOT NULL",
    )
    .all() as Array<{message_id: string; project_id: string; acked_at: string}>;
  const audits = database.prepare(
    `SELECT actor_agent_id, payload FROM audit_events
     WHERE project_id = ? AND event_type = 'message.acked' AND actor_agent_id IS NOT NULL`,
  );
  for (const message of broadcasts) {
    let matchedActor = false;
    for (const audit of audits.all(message.project_id) as Array<{actor_agent_id: string; payload: string}>) {
      let payload: unknown;
      try {
        payload = JSON.parse(audit.payload);
      } catch {
        continue;
      }
      if (
        payload === null ||
        typeof payload !== "object" ||
        (payload as {message_id?: unknown}).message_id !== message.message_id
      ) {
        continue;
      }
      const inAudience = database
        .prepare("SELECT 1 FROM message_audience WHERE message_id = ? AND agent_id = ?")
        .pluck()
        .get(message.message_id, audit.actor_agent_id);
      if (inAudience) {
        database
          .prepare(
            "INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at) VALUES(?, ?, ?)",
          )
          .run(message.message_id, audit.actor_agent_id, message.acked_at);
        matchedActor = true;
      }
    }
    if (!matchedActor) uncertainBroadcasts += 1;
  }
  database.prepare("INSERT INTO relay_meta(key, value) VALUES(?, ?)").run(marker, utcTimestamp(now));
  if (uncertainBroadcasts > 0) {
    database
      .prepare("INSERT OR REPLACE INTO relay_meta(key, value) VALUES(?, ?)")
      .run("uncertain_legacy_broadcast_receipts", String(uncertainBroadcasts));
  }
}

function activeLease(
  database: Database.Database,
  projectId: string,
  canonicalId: string,
  nowSeconds: number,
): LeaseRow | undefined {
  return database
    .prepare(
      `SELECT lease_id, expires_at FROM leases
       WHERE project_id = ? AND canonical_resource_id = ? AND state = 'active' AND expires_at > ?
       LIMIT 1`,
    )
    .get(projectId, canonicalId, nowSeconds) as LeaseRow | undefined;
}

function normalizeExistingResources(
  database: Database.Database,
  now: DateFactory,
  nowSeconds: () => number,
): void {
  const rows = database
    .prepare("SELECT project_id, canonical_id, fencing_epoch FROM resources")
    .all() as ResourceRow[];
  for (const row of rows) {
    let canonical: string;
    try {
      canonical = canonicalResourceId(row.canonical_id);
    } catch (error: unknown) {
      const active = activeLease(database, row.project_id, row.canonical_id, nowSeconds());
      if (active) {
        throw new RelayError("active lease uses a legacy resource id that cannot be normalized", {
          code: "resource_migration_conflict",
          details: {
            project_id: row.project_id,
            canonical_resource_id: row.canonical_id,
            lease_id: active.lease_id,
            expires_at: active.expires_at,
          },
          remediation:
            "Wait for the legacy lease TTL to expire, then restart the relay and repair the resource id offline.",
          cause: error,
        });
      }
      continue;
    }
    if (canonical === row.canonical_id) continue;
    const existing = database
      .prepare("SELECT fencing_epoch FROM resources WHERE project_id = ? AND canonical_id = ?")
      .get(row.project_id, canonical) as {fencing_epoch: number} | undefined;
    if (existing) {
      const timestamp = nowSeconds();
      const legacyActive = activeLease(database, row.project_id, row.canonical_id, timestamp);
      const canonicalActive = activeLease(database, row.project_id, canonical, timestamp);
      if (legacyActive || (canonicalActive && row.fencing_epoch > existing.fencing_epoch)) {
        const leases = [legacyActive, canonicalActive].filter((lease): lease is LeaseRow => Boolean(lease));
        throw new RelayError("resource normalization would invalidate or merge active leases", {
          code: "resource_migration_conflict",
          details: {
            project_id: row.project_id,
            legacy_resource_id: row.canonical_id,
            canonical_resource_id: canonical,
            active_lease_ids: leases.map((lease) => lease.lease_id),
            latest_expiry: leases.length > 0 ? Math.max(...leases.map((lease) => lease.expires_at)) : null,
          },
          remediation: "Wait for the listed lease TTLs to expire before restarting the upgraded relay.",
        });
      }
      const epoch = Math.max(existing.fencing_epoch, row.fencing_epoch);
      database
        .prepare(
          "UPDATE resources SET fencing_epoch = ?, updated_at = ? WHERE project_id = ? AND canonical_id = ?",
        )
        .run(epoch, utcTimestamp(now), row.project_id, canonical);
      database
        .prepare(
          "UPDATE leases SET canonical_resource_id = ? WHERE project_id = ? AND canonical_resource_id = ?",
        )
        .run(canonical, row.project_id, row.canonical_id);
      database
        .prepare("DELETE FROM resources WHERE project_id = ? AND canonical_id = ?")
        .run(row.project_id, row.canonical_id);
    } else {
      database
        .prepare(
          "UPDATE resources SET canonical_id = ?, updated_at = ? WHERE project_id = ? AND canonical_id = ?",
        )
        .run(canonical, utcTimestamp(now), row.project_id, row.canonical_id);
      database
        .prepare(
          "UPDATE leases SET canonical_resource_id = ? WHERE project_id = ? AND canonical_resource_id = ?",
        )
        .run(canonical, row.project_id, row.canonical_id);
    }
  }
}

export function openRelayStore(options: OpenRelayStoreOptions): RelayStore {
  ensureBaseDirectories(options.paths);
  const path = options.databasePath ?? options.paths.relayDatabase;
  mkdirSync(dirname(path), {mode: 0o700, recursive: true});
  const now = options.now ?? (() => new Date());
  const nowSeconds = options.nowSeconds ?? (() => Date.now() / 1_000);
  const database = new Database(path, {timeout: 30_000});
  try {
    database.pragma("foreign_keys = ON");
    database.pragma("journal_mode = WAL");
    database.pragma("busy_timeout = 30000");
    database
      .transaction(() => {
        database.exec(RELAY_SCHEMA);
        ensureAgentColumns(database);
        ensureMessageColumns(database);
        ensureMessageAudience(database, now);
        ensureMessageReceipts(database, now);
        ensureProjects(database, now);
        normalizeExistingResources(database, now, nowSeconds);
      })
      .immediate();
    setPrivateFileMode(path);
  } catch (error: unknown) {
    database.close();
    throw error;
  }

  let closed = false;
  return {
    path,
    journalMode: () => String(database.pragma("journal_mode", {simple: true})),
    foreignKeysEnabled: () => Number(database.pragma("foreign_keys", {simple: true})) === 1,
    busyTimeoutMilliseconds: () => Number(database.pragma("busy_timeout", {simple: true})),
    integrityCheck: () => String(database.pragma("integrity_check", {simple: true})),
    backup: async (destination) => {
      mkdirSync(dirname(destination), {mode: 0o700, recursive: true});
      await database.backup(destination);
      setPrivateFileMode(destination);
    },
    close: () => {
      if (closed) return;
      closed = true;
      database.close();
    },
  };
}
