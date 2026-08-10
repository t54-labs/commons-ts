import type Database from "better-sqlite3";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import type {RelayEvent} from "../contracts/index.js";
import {CommonsError, RelayEventValidator} from "../contracts/index.js";
import {canonicalJson} from "../core/index.js";
import type {DateFactory} from "../core/index.js";
import {openPrivateSqliteDatabase} from "../process/private-sqlite.js";
import {utcTimestamp} from "../core/index.js";
import {
  createMigrationStatementRunner,
  sqliteSchemaObjectsPresent,
} from "./migration-runner.js";
import type {MigrationFaultInjector} from "./migration-runner.js";

export const REMOTE_SUBSCRIPTION_SCHEMA_VERSION = 1;

const REMOTE_SUBSCRIPTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS subscription_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscription_events (
  remote_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  actor_agent_id TEXT,
  actor_handle TEXT,
  actor_runtime TEXT,
  resource_id TEXT,
  payload TEXT NOT NULL,
  event_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY(remote_name, project_id, subscriber_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_subscription_events_received
  ON subscription_events(remote_name, project_id, subscriber_id, received_at, event_id);

CREATE TABLE IF NOT EXISTS subscription_snapshots (
  remote_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  reconciled_at TEXT NOT NULL,
  PRIMARY KEY(remote_name, project_id, subscriber_id)
);

CREATE TABLE IF NOT EXISTS subscription_targets (
  remote_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(remote_name, project_id, subscriber_id)
);
`;

const REMOTE_SUBSCRIPTION_SCHEMA_OBJECTS = [
  {type: "table", name: "subscription_meta"},
  {type: "table", name: "subscription_events"},
  {type: "index", name: "idx_subscription_events_received"},
  {type: "table", name: "subscription_snapshots"},
  {type: "table", name: "subscription_targets"},
] as const;

function currentRemoteSubscriptionSchemaVersion(database: Database.Database): number | null {
  if (!sqliteSchemaObjectsPresent(database, REMOTE_SUBSCRIPTION_SCHEMA_OBJECTS)) return null;
  const value = database
    .prepare("SELECT value FROM subscription_meta WHERE key = 'schema_version'")
    .pluck()
    .get();
  return value === undefined ? null : Number(value);
}

export interface RemoteSubscriptionScope {
  remote: string;
  project: string;
  subscriber: string;
}

export interface RemoteSubscriptionEventRecord extends RemoteSubscriptionScope {
  event: RelayEvent;
  received_at: string;
}

export interface RemoteSubscriptionSnapshot extends RemoteSubscriptionScope {
  agent_id: string;
  event_id: number;
  reason: "startup" | "reconnect" | "event";
  state: Record<string, unknown>;
  reconciled_at: string;
}

export interface RemoteSubscriptionTarget extends RemoteSubscriptionScope {
  agent_id: string;
  enabled: boolean;
  updated_at: string;
}

export interface UpsertRemoteSubscriptionTarget extends RemoteSubscriptionScope {
  agent_id: string;
  enabled?: boolean;
}

export interface RecordRemoteSubscriptionEventResult {
  inserted: boolean;
  event_id: number;
}

export interface ResetRemoteSubscriptionResult {
  events_deleted: number;
  snapshots_deleted: number;
}

export interface RemoteSubscriptionStore {
  readonly path: string;
  schemaVersion(): number;
  recordEvent(record: RemoteSubscriptionEventRecord): RecordRemoteSubscriptionEventResult;
  saveSnapshot(snapshot: RemoteSubscriptionSnapshot): void;
  getSnapshot(scope: RemoteSubscriptionScope): RemoteSubscriptionSnapshot | null;
  listEvents(scope: RemoteSubscriptionScope, afterEventId?: number): RemoteSubscriptionEventRecord[];
  resetStream(scope: RemoteSubscriptionScope): ResetRemoteSubscriptionResult;
  upsertTarget(target: UpsertRemoteSubscriptionTarget): RemoteSubscriptionTarget;
  getAgentBinding(scope: RemoteSubscriptionScope): string | null;
  getTarget(scope: RemoteSubscriptionScope): RemoteSubscriptionTarget | null;
  removeTarget(scope: RemoteSubscriptionScope): boolean;
  listTargets(enabledOnly?: boolean): RemoteSubscriptionTarget[];
  close(): void;
}

export interface OpenRemoteSubscriptionStoreOptions {
  paths: CommonsPaths;
  now?: DateFactory;
  migrationFaultInjector?: MigrationFaultInjector;
}

interface EventRow {
  remote_name: string;
  project_id: string;
  subscriber_id: string;
  event_id: number;
  event_type: string;
  actor_agent_id: string | null;
  actor_handle: string | null;
  actor_runtime: string | null;
  resource_id: string | null;
  payload: string;
  event_json: string;
  created_at: string;
  received_at: string;
}

interface SnapshotRow {
  remote_name: string;
  project_id: string;
  subscriber_id: string;
  agent_id: string;
  event_id: number;
  reason: "startup" | "reconnect" | "event";
  state: string;
  reconciled_at: string;
}

interface TargetRow {
  remote_name: string;
  project_id: string;
  subscriber_id: string;
  agent_id: string;
  enabled: 0 | 1;
  updated_at: string;
}

function requireScope(scope: RemoteSubscriptionScope): void {
  for (const [field, value] of [
    ["remote", scope.remote],
    ["project", scope.project],
    ["subscriber", scope.subscriber],
  ] as const) {
    if (!value.trim()) {
      throw new CommonsError(`remote subscription ${field} is required`, {
        code: "remote_subscription_scope_required",
      });
    }
  }
}

function requireEventId(eventId: number, allowZero: boolean): void {
  if (!Number.isSafeInteger(eventId) || eventId < (allowZero ? 0 : 1)) {
    throw new CommonsError("remote subscription event id is invalid", {
      code: "invalid_event_cursor",
      details: {event_id: eventId},
    });
  }
}

function requireAgentBinding(
  subscriber: string,
  actualAgentId: string,
  expectedAgentId: string | undefined,
): void {
  if (expectedAgentId === undefined || expectedAgentId === actualAgentId) return;
  throw new CommonsError("remote subscription cannot be rebound to another Agent", {
    code: "remote_subscription_subscriber_rebound",
    details: {
      subscriber,
      expected_agent_id: expectedAgentId,
      actual_agent_id: actualAgentId,
    },
    remediation: "Create a new subscriber id for the new Agent identity.",
  });
}

function nextTargetTimestamp(now: DateFactory, previous: string | undefined): string {
  const candidate = utcTimestamp(now);
  if (previous === undefined || candidate > previous) return candidate;
  const previousMilliseconds = Date.parse(previous);
  if (!Number.isFinite(previousMilliseconds)) {
    throw new CommonsError("remote subscription target timestamp is invalid", {
      code: "remote_subscription_state_invalid",
    });
  }
  return utcTimestamp(() => new Date(previousMilliseconds + 1_000));
}

function parseObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error: unknown) {
    throw new CommonsError(`invalid ${label} JSON in remote subscription state`, {
      code: "invalid_remote_subscription_state",
      cause: error,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CommonsError(`invalid ${label} JSON in remote subscription state`, {
      code: "invalid_remote_subscription_state",
    });
  }
  return parsed as Record<string, unknown>;
}

function eventFromRow(row: EventRow): RemoteSubscriptionEventRecord {
  const event = parseObject(row.event_json, "event");
  if (!RelayEventValidator.Check(event)) {
    throw new CommonsError("invalid event JSON in remote subscription state", {
      code: "invalid_remote_subscription_state",
    });
  }
  return {
    remote: row.remote_name,
    project: row.project_id,
    subscriber: row.subscriber_id,
    event: event as RelayEvent,
    received_at: row.received_at,
  };
}

function snapshotFromRow(row: SnapshotRow): RemoteSubscriptionSnapshot {
  return {
    remote: row.remote_name,
    project: row.project_id,
    subscriber: row.subscriber_id,
    agent_id: row.agent_id,
    event_id: row.event_id,
    reason: row.reason,
    state: parseObject(row.state, "snapshot"),
    reconciled_at: row.reconciled_at,
  };
}

function targetFromRow(row: TargetRow): RemoteSubscriptionTarget {
  return {
    remote: row.remote_name,
    project: row.project_id,
    subscriber: row.subscriber_id,
    agent_id: row.agent_id,
    enabled: row.enabled === 1,
    updated_at: row.updated_at,
  };
}

export function openRemoteSubscriptionStore(
  options: OpenRemoteSubscriptionStoreOptions,
): RemoteSubscriptionStore {
  ensureBaseDirectories(options.paths);
  const path = options.paths.remoteSubscriptionDatabase;
  const guarded = openPrivateSqliteDatabase(
    path,
    {timeout: 30_000},
    "Commons remote subscription database",
  );
  const database = guarded.database;
  const now = options.now ?? (() => new Date());
  let schemaVersion = REMOTE_SUBSCRIPTION_SCHEMA_VERSION;
  const protectDatabaseFiles = (): void => guarded.verify();
  try {
    database.pragma("busy_timeout = 5000");
    const currentVersion = currentRemoteSubscriptionSchemaVersion(database);
    const journalMode = String(database.pragma("journal_mode", {simple: true})).toLowerCase();
    if (journalMode !== "wal") database.pragma("journal_mode = WAL");
    if (currentVersion === REMOTE_SUBSCRIPTION_SCHEMA_VERSION) {
      schemaVersion = currentVersion;
    } else {
      const migration = createMigrationStatementRunner({
        database,
        store: "remote-subscription",
        faultInjector: options.migrationFaultInjector,
      });
      database.transaction(() => {
        migration.execScript("base-schema", REMOTE_SUBSCRIPTION_SCHEMA);
        const version = database
          .prepare("SELECT value FROM subscription_meta WHERE key = 'schema_version'")
          .pluck()
          .get();
        if (version === undefined) {
          migration.run("schema-version", () =>
            database
              .prepare("INSERT INTO subscription_meta(key, value) VALUES('schema_version', ?)")
              .run(String(REMOTE_SUBSCRIPTION_SCHEMA_VERSION)),
          );
        } else if (Number(version) !== REMOTE_SUBSCRIPTION_SCHEMA_VERSION) {
          throw new CommonsError(
            `unsupported remote subscription schema version: ${String(version)}`,
            {
              code: "unsupported_schema_version",
              details: {path, expected: REMOTE_SUBSCRIPTION_SCHEMA_VERSION, actual: version},
            },
          );
        } else {
          schemaVersion = Number(version);
        }
      }).immediate();
      protectDatabaseFiles();
    }
  } catch (error: unknown) {
    database.close();
    throw error;
  }

  const recordEventTransaction = database.transaction(
    (record: RemoteSubscriptionEventRecord): RecordRemoteSubscriptionEventResult => {
      requireScope(record);
      requireEventId(record.event.event_id, false);
      if (!RelayEventValidator.Check(record.event)) {
        throw new CommonsError("remote subscription event is invalid", {
          code: "invalid_relay_event",
        });
      }
      if (record.event.project_id !== record.project) {
        throw new CommonsError("Relay event Project does not match the subscription", {
          code: "remote_subscription_project_mismatch",
          details: {expected_project: record.project, event_project: record.event.project_id},
        });
      }
      const payload = canonicalJson(record.event.payload);
      const eventJson = canonicalJson(record.event);
      const existing = database
        .prepare(
          `SELECT * FROM subscription_events
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND event_id = ?`,
        )
        .get(record.remote, record.project, record.subscriber, record.event.event_id) as
        | EventRow
        | undefined;
      if (existing) {
        if (existing.event_json !== eventJson) {
          throw new CommonsError("Relay event id was replayed with different content", {
            code: "remote_event_conflict",
            details: {
              remote: record.remote,
              project: record.project,
              subscriber: record.subscriber,
              event_id: record.event.event_id,
            },
          });
        }
        return {inserted: false, event_id: record.event.event_id};
      }
      database
        .prepare(
          `INSERT INTO subscription_events(
             remote_name, project_id, subscriber_id, event_id, event_type,
             actor_agent_id, actor_handle, actor_runtime, resource_id, payload, event_json,
             created_at, received_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.remote,
          record.project,
          record.subscriber,
          record.event.event_id,
          record.event.event_type,
          record.event.actor_agent_id,
          record.event.actor_handle ?? null,
          record.event.actor_runtime ?? null,
          record.event.resource_id,
          payload,
          eventJson,
          record.event.created_at,
          record.received_at,
        );
      return {inserted: true, event_id: record.event.event_id};
    },
  );

  const saveSnapshotTransaction = database.transaction((snapshot: RemoteSubscriptionSnapshot) => {
    requireScope(snapshot);
    const agentId = snapshot.agent_id.trim();
    if (!agentId) {
      throw new CommonsError("remote subscription Agent id is required", {
        code: "remote_subscription_agent_required",
      });
    }
    requireEventId(snapshot.event_id, true);
    const existing = database
      .prepare(
        `SELECT agent_id, event_id FROM subscription_snapshots
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
      )
      .get(snapshot.remote, snapshot.project, snapshot.subscriber) as
        | Pick<SnapshotRow, "agent_id" | "event_id">
        | undefined;
    const target = database
      .prepare(
        `SELECT * FROM subscription_targets
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
      )
      .get(snapshot.remote, snapshot.project, snapshot.subscriber) as TargetRow | undefined;
    requireAgentBinding(snapshot.subscriber, agentId, existing?.agent_id);
    requireAgentBinding(snapshot.subscriber, agentId, target?.agent_id);
    const persistedEventId =
      existing === undefined ? snapshot.event_id : Math.max(existing.event_id, snapshot.event_id);
    database
      .prepare(
        `INSERT INTO subscription_snapshots(
           remote_name, project_id, subscriber_id, agent_id, event_id, reason, state, reconciled_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(remote_name, project_id, subscriber_id) DO UPDATE SET
           event_id = excluded.event_id,
           reason = excluded.reason,
           state = excluded.state,
           reconciled_at = excluded.reconciled_at`,
      )
      .run(
        snapshot.remote,
        snapshot.project,
        snapshot.subscriber,
        agentId,
        persistedEventId,
        snapshot.reason,
        canonicalJson(snapshot.state),
        snapshot.reconciled_at,
      );
  });

  const upsertTargetTransaction = database.transaction(
    (target: UpsertRemoteSubscriptionTarget): RemoteSubscriptionTarget => {
      requireScope(target);
      const agentId = target.agent_id.trim();
      if (!agentId) {
        throw new CommonsError("remote subscription Agent id is required", {
          code: "remote_subscription_agent_required",
        });
      }
      const existing = database
        .prepare(
          `SELECT * FROM subscription_targets
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(target.remote, target.project, target.subscriber) as TargetRow | undefined;
      const snapshot = database
        .prepare(
          `SELECT agent_id FROM subscription_snapshots
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(target.remote, target.project, target.subscriber) as
          | Pick<SnapshotRow, "agent_id">
          | undefined;
      requireAgentBinding(target.subscriber, agentId, existing?.agent_id);
      requireAgentBinding(target.subscriber, agentId, snapshot?.agent_id);
      const enabled = target.enabled ?? true;
      const updatedAt = nextTargetTimestamp(now, existing?.updated_at);
      database
        .prepare(
          `INSERT INTO subscription_targets(
             remote_name, project_id, subscriber_id, agent_id, enabled, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(remote_name, project_id, subscriber_id) DO UPDATE SET
             enabled = excluded.enabled,
             updated_at = excluded.updated_at`,
        )
        .run(
          target.remote,
          target.project,
          target.subscriber,
          agentId,
          enabled ? 1 : 0,
          updatedAt,
        );
      return {
        remote: target.remote,
        project: target.project,
        subscriber: target.subscriber,
        agent_id: agentId,
        enabled,
        updated_at: updatedAt,
      };
    },
  );

  const resetStreamTransaction = database.transaction(
    (scope: RemoteSubscriptionScope): ResetRemoteSubscriptionResult => {
      requireScope(scope);
      const events = database
        .prepare(
          `DELETE FROM subscription_events
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .run(scope.remote, scope.project, scope.subscriber);
      const snapshots = database
        .prepare(
          `DELETE FROM subscription_snapshots
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .run(scope.remote, scope.project, scope.subscriber);
      return {
        events_deleted: events.changes,
        snapshots_deleted: snapshots.changes,
      };
    },
  );

  return {
    path,
    schemaVersion: () => schemaVersion,
    recordEvent: (record) => recordEventTransaction(record),
    saveSnapshot: (snapshot) => saveSnapshotTransaction(snapshot),
    getSnapshot: (scope) => {
      requireScope(scope);
      const row = database
        .prepare(
          `SELECT * FROM subscription_snapshots
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(scope.remote, scope.project, scope.subscriber) as SnapshotRow | undefined;
      return row ? snapshotFromRow(row) : null;
    },
    listEvents: (scope, afterEventId = 0) => {
      requireScope(scope);
      requireEventId(afterEventId, true);
      const rows = database
        .prepare(
          `SELECT * FROM subscription_events
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND event_id > ?
           ORDER BY event_id ASC`,
        )
        .all(scope.remote, scope.project, scope.subscriber, afterEventId) as EventRow[];
      return rows.map(eventFromRow);
    },
    resetStream: (scope) => resetStreamTransaction.immediate(scope),
    upsertTarget: (target) => upsertTargetTransaction.immediate(target),
    getAgentBinding: (scope) => {
      requireScope(scope);
      const target = database
        .prepare(
          `SELECT agent_id FROM subscription_targets
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(scope.remote, scope.project, scope.subscriber) as
          | Pick<TargetRow, "agent_id">
          | undefined;
      const snapshot = database
        .prepare(
          `SELECT agent_id FROM subscription_snapshots
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(scope.remote, scope.project, scope.subscriber) as
          | Pick<SnapshotRow, "agent_id">
          | undefined;
      if (
        target !== undefined
        && snapshot !== undefined
        && target.agent_id !== snapshot.agent_id
      ) {
        throw new CommonsError("remote subscription Agent bindings are inconsistent", {
          code: "remote_subscription_binding_corrupt",
          details: {subscriber: scope.subscriber},
          remediation: "Remove the conflicting subscriber state before retrying.",
        });
      }
      return target?.agent_id ?? snapshot?.agent_id ?? null;
    },
    getTarget: (scope) => {
      requireScope(scope);
      const row = database
        .prepare(
          `SELECT * FROM subscription_targets
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(scope.remote, scope.project, scope.subscriber) as TargetRow | undefined;
      return row ? targetFromRow(row) : null;
    },
    removeTarget: (scope) => {
      requireScope(scope);
      const result = database
        .prepare(
          `DELETE FROM subscription_targets
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .run(scope.remote, scope.project, scope.subscriber);
      return result.changes > 0;
    },
    listTargets: (enabledOnly = false) => {
      const rows = database
        .prepare(
          `SELECT * FROM subscription_targets
           ${enabledOnly ? "WHERE enabled = 1" : ""}
           ORDER BY remote_name, project_id, subscriber_id`,
        )
        .all() as TargetRow[];
      return rows.map(targetFromRow);
    },
    close: () => database.close(),
  };
}
