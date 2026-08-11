import Database from "better-sqlite3";
import {randomInt, randomUUID} from "node:crypto";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {CommonsError, RelayDenied, RelayError} from "../contracts/index.js";
import type {
  RelayEvent,
  RelayInboxOptions,
  RelayInboxResult,
  RelayLeasePayload,
  RelayLeaseRecord,
  RelayLeaseRelease,
  RelayLeaseRenewal,
  RelayMessageAck,
  RelayMessageArchive,
  RelayMessagePayload,
  RelayMessageRecord,
  RelayTaskListOptions,
  RelayTaskPayload,
  RelayTaskRecord,
} from "../contracts/index.js";
import {
  canonicalJson,
  canonicalResourceId,
  handleHasUserPrefix,
  hashAuditEvent,
  MAX_AGENT_HANDLE_LENGTH,
  makeCommonsId,
  profileFromName,
  qualifyName,
  utcTimestamp,
} from "../core/index.js";
import type {CommonsIdPrefix, DateFactory, UserProfile} from "../core/index.js";
import {normalizeProjectKey, trimProjectId} from "../core/project.js";
import {withFileLockAcquisitionMutex} from "../process/file-lock-mutex.js";
import {openPrivateSqliteDatabase} from "../process/private-sqlite.js";
import {normalizeRegisteredRuntime} from "../runtime/index.js";
import {createRelayConsoleOperations} from "./relay-console.js";
import type {RelayConsoleOperations} from "./relay-console.js";
import {createRelayLeaseOperations} from "./relay-leases.js";
import {createRelayMessageOperations} from "./relay-messages.js";
import {relayPresence} from "./relay-presence.js";
import {createRelayTaskOperations} from "./relay-tasks.js";
import {createMigrationStatementRunner} from "./migration-runner.js";
import type {MigrationFaultInjector, MigrationStatementRunner} from "./migration-runner.js";
import {replaceSqliteBackupAtomically} from "./sqlite-backup.js";
import type {SqliteBackupFaultInjector, SqliteBackupResult} from "./sqlite-backup.js";
import {openSqliteMaintenanceLock} from "./sqlite-maintenance-lock.js";
import {
  RELAY_MIGRATION_MARKERS,
  RELAY_SCHEMA,
  RELAY_SCHEMA_VERSION,
  RELAY_SCHEMA_VERSION_KEY,
} from "./relay-schema.js";

export interface OpenRelayStoreOptions {
  paths: CommonsPaths;
  databasePath?: string;
  now?: DateFactory;
  nowSeconds?: () => number;
  makeId?: (prefix: CommonsIdPrefix) => string;
  makeStreamId?: () => string;
  randomIndex?: (maximumExclusive: number) => number;
  requireUserPrefix?: boolean;
  backupMaxAgeSeconds?: number;
  maintenanceLockTimeoutMilliseconds?: number;
  migrationFaultInjector?: MigrationFaultInjector;
  backupFaultInjector?: SqliteBackupFaultInjector;
}

export interface RelayAgentRecord {
  project_id: string;
  agent_id: string;
  handle: string | null;
  contact_code: string | null;
  name: string | null;
  user_name: string | null;
  user_slug: string | null;
  runtime: string;
  host: string | null;
  workspace: string | null;
  task_id: string | null;
  status: string;
  registered_at: string;
  heartbeat_at: string;
}

export interface RelayAgentPresence extends RelayAgentRecord {
  presence: "online" | "idle" | "offline";
  active: boolean;
  last_seen_at: string;
  last_seen_seconds: number;
}

export type RelayAgentPayload = Readonly<Record<string, unknown>>;

export interface RelayStatus {
  ok: true;
  service: "commons-relay";
  protocol_version: 1;
  project_id: string;
  agents: number;
  active_leases: number;
  event_stream: RelayEventStreamDescriptor;
  features: Record<string, boolean>;
  security_model: {
    authentication: "shared_bearer_token";
    actor_bound: false;
    project_authorization: "trusted_team_namespace";
    trust_boundary: "single_trusted_team";
  };
}

export interface RelayEventStreamDescriptor {
  stream_id: string;
  latest_event_id: number;
  latest_event_hash: string | null;
}

export interface RelayOperationalStatus {
  ready: boolean;
  reason: "database_unavailable" | "database_configuration_invalid" | "migration_incomplete" | null;
  database: {
    journal_mode: string | null;
    foreign_keys: boolean | null;
    busy_timeout_ms: number | null;
  };
  migrations: {
    expected_version: number;
    current_version: number | null;
    expected: readonly string[];
    applied: string[];
    pending: string[];
    uncertain_legacy_broadcast_receipts: number | null;
  };
  backup: {
    state: "current" | "missing" | "stale" | "unknown";
    last_success_at: string | null;
    age_seconds: number | null;
    max_age_seconds: number;
  };
}

export interface RelayStore extends RelayConsoleOperations {
  readonly path: string;
  journalMode(): string;
  foreignKeysEnabled(): boolean;
  busyTimeoutMilliseconds(): number;
  integrityCheck(): string;
  operationalStatus(): RelayOperationalStatus;
  backup(destination: string): Promise<SqliteBackupResult>;
  registerAgent(payload: RelayAgentPayload): RelayAgentRecord;
  heartbeatAgent(payload: RelayAgentPayload): RelayAgentPresence;
  listAgents(projectId: string): RelayAgentPresence[];
  sendMessage(payload: RelayMessagePayload): RelayMessageRecord;
  fetchInbox(projectId: string, agentId: string, options?: RelayInboxOptions): RelayInboxResult;
  getMessage(projectId: string, messageId: string, agentId: string): RelayMessageArchive;
  ackMessage(messageId: string, agentId?: string | null, projectId?: string | null): RelayMessageAck;
  acquireLease(payload: RelayLeasePayload): RelayLeaseRecord;
  listLeases(projectId: string, activeOnly?: boolean): RelayLeaseRecord[];
  renewLease(leaseId: string, payload: RelayLeasePayload): RelayLeaseRenewal;
  releaseLease(
    leaseId: string,
    holderAgentId?: string | null,
    projectId?: string | null,
    fencingEpoch?: unknown,
  ): RelayLeaseRelease;
  createTask(payload: RelayTaskPayload): RelayTaskRecord;
  updateTask(taskId: string, payload: RelayTaskPayload): RelayTaskRecord;
  listTasks(projectId: string, options?: RelayTaskListOptions): RelayTaskRecord[];
  getTask(projectId: string, taskId: string): RelayTaskRecord;
  eventsAfter(projectId: string, afterEventId: number, limit?: number): RelayEvent[];
  eventStreamDescriptor(projectId: string): RelayEventStreamDescriptor;
  validateEventCursor(
    projectId: string,
    eventId: number,
    streamId: string | null,
    eventHash: string | null,
  ): RelayEventStreamDescriptor;
  status(projectId: string): RelayStatus;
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

interface RelayAuditHashRow {
  event_id: number;
  project_id: string | null;
  event_type: string;
  actor_agent_id: string | null;
  resource_id: string | null;
  payload: string;
  created_at: string;
}

const EVENT_STREAM_ID_KEY = "event_stream_id";
const EVENT_HASH_CHAIN_MARKER = "event_hash_chain_v3";
const EVENT_HASH_KEY_PREFIX = "event_hash_v3:";
const EVENT_HASH_HEAD_KEY = "event_hash_head_v3";
const EVENT_HASH_GENESIS = "0".repeat(64);

interface RelayEventHashHead {
  event_id: number;
  event_hash: string;
}

function relayEventHashHead(database: Database.Database): RelayEventHashHead | null {
  const raw = database
    .prepare("SELECT value FROM relay_meta WHERE key = ?")
    .pluck()
    .get(EVENT_HASH_HEAD_KEY);
  if (raw === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(String(raw));
  } catch (error: unknown) {
    throw new CommonsError("Relay audit hash head is invalid", {
      code: "relay_audit_chain_invalid",
      cause: error,
    });
  }
  if (
    value === null
    || typeof value !== "object"
    || !Number.isSafeInteger((value as {event_id?: unknown}).event_id)
    || Number((value as {event_id?: unknown}).event_id) < 0
    || typeof (value as {event_hash?: unknown}).event_hash !== "string"
    || !/^[0-9a-f]{64}$/u.test(String((value as {event_hash?: unknown}).event_hash))
  ) {
    throw new CommonsError("Relay audit hash head is invalid", {
      code: "relay_audit_chain_invalid",
    });
  }
  return {
    event_id: Number((value as {event_id: number}).event_id),
    event_hash: String((value as {event_hash: string}).event_hash),
  };
}

function columns(database: Database.Database, table: string): Set<string> {
  return new Set(
    (database.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as ColumnRow[]).map(
      (column) => column.name,
    ),
  );
}

function ensureAgentColumns(
  database: Database.Database,
  migration: MigrationStatementRunner,
): void {
  const existing = columns(database, "agents");
  const additions: Array<[string, string]> = [
    ["handle", "TEXT"],
    ["contact_code", "TEXT"],
    ["user_name", "TEXT"],
    ["user_slug", "TEXT"],
    ["host", "TEXT"],
  ];
  for (const [name, type] of additions) {
    if (!existing.has(name)) {
      migration.run(`agent-columns.add-${name}`, () =>
        database.exec(`ALTER TABLE agents ADD COLUMN ${name} ${type}`),
      );
    }
  }
  migration.execScript("agent-indexes", `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_handle
      ON agents(project_id, handle)
      WHERE handle IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_contact_code
      ON agents(project_id, contact_code)
      WHERE contact_code IS NOT NULL;
  `);
}

function ensureMessageColumns(
  database: Database.Database,
  migration: MigrationStatementRunner,
): void {
  const existing = columns(database, "messages");
  const addedAudiencePolicy = !existing.has("audience_policy");
  if (addedAudiencePolicy) {
    migration.run("message-columns.add-audience-policy", () =>
      database.exec(
        "ALTER TABLE messages ADD COLUMN audience_policy TEXT NOT NULL DEFAULT 'legacy_registered_at_send'",
      ),
    );
  }
  migration.run("message-columns.backfill-audience-policy", () =>
    database
      .prepare(
        `UPDATE messages
         SET audience_policy = CASE
           WHEN recipient_agent_id IS NULL THEN 'legacy_registered_at_send'
           ELSE 'direct_recipient'
         END
         WHERE ? OR audience_policy IS NULL OR audience_policy = ''`,
      )
      .run(addedAudiencePolicy ? 1 : 0),
  );
}

function humanizeProjectId(projectId: string): string {
  const words = projectId.replaceAll(/[-_]+/g, " ").trim().split(/\s+/u).filter(Boolean);
  const display = words
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1).toLowerCase()}`)
    .join(" ");
  return display || projectId;
}

function resolveProjectId(database: Database.Database, projectId: string): string {
  const raw = trimProjectId(projectId);
  if (!raw) return projectId;
  // Resolution is intentionally lookup-only. Existing duplicate rows may own
  // related state and must not be merged without a backed-up data migration.
  const exactProjectId = database
    .prepare("SELECT project_id FROM projects WHERE project_id = ?")
    .get(raw) as {project_id: string} | undefined;
  if (exactProjectId) return exactProjectId.project_id;
  const exactDisplayName = database
    .prepare("SELECT project_id FROM projects WHERE display_name = ? ORDER BY created_at, project_id")
    .get(raw) as {project_id: string} | undefined;
  if (exactDisplayName) return exactDisplayName.project_id;
  const requested = normalizeProjectKey(raw);
  const projects = database
    .prepare("SELECT project_id, display_name FROM projects ORDER BY created_at")
    .all() as Array<{project_id: string; display_name: string}>;
  for (const project of projects) {
    if (
      normalizeProjectKey(project.project_id) === requested
      || normalizeProjectKey(project.display_name) === requested
    ) {
      return project.project_id;
    }
  }
  return raw;
}

function required(payload: RelayAgentPayload, key: string): string {
  const value = payload[key];
  if (value === null || value === undefined || value === "") {
    throw new RelayError(`missing required field: ${key}`);
  }
  return String(value);
}

function normalizeRelayHandle(value: unknown): string | null {
  if (!value) return null;
  let handle = String(value).trim().toLowerCase();
  if (handle.startsWith("@")) handle = handle.slice(1);
  const cleaned = Array.from(handle)
    .filter((character) => /^[\p{L}\p{N}]$/u.test(character) || ["-", "_", "."].includes(character))
    .join("");
  return cleaned || null;
}

function normalizeContactCode(value: unknown): string | null {
  if (!value) return null;
  let code = String(value).trim().toUpperCase();
  if (code.startsWith("#")) code = code.slice(1);
  const cleaned = Array.from(code)
    .filter((character) => /^[\p{L}\p{N}]$/u.test(character))
    .join("");
  return cleaned || null;
}

function ensureProjectRecord(
  database: Database.Database,
  projectId: string,
  timestamp: string,
): void {
  projectId = resolveProjectId(database, projectId);
  database
    .prepare(
      `INSERT INTO projects(project_id, display_name, created_at, updated_at, last_activity_at)
       VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         updated_at = excluded.updated_at,
         last_activity_at = excluded.last_activity_at`,
    )
    .run(projectId, humanizeProjectId(projectId), timestamp, timestamp, timestamp);
}

function relayAuditHashPayload(row: {
  project_id: string | null;
  actor_agent_id: string | null;
  resource_id: string | null;
  payload: string;
}): Record<string, unknown> {
  return {
    project_id: row.project_id,
    actor_agent_id: row.actor_agent_id,
    resource_id: row.resource_id,
    payload_json: row.payload,
  };
}

function ensureEventStreamIdentity(
  database: Database.Database,
  migration: MigrationStatementRunner,
  makeStreamId: () => string,
): string {
  const existing = database
    .prepare("SELECT value FROM relay_meta WHERE key = ?")
    .pluck()
    .get(EVENT_STREAM_ID_KEY);
  if (existing !== undefined) {
    const streamId = String(existing);
    if (!/^stream_[0-9a-f]{32}$/u.test(streamId)) {
      throw new CommonsError("Relay event stream identity is invalid", {
        code: "invalid_event_stream_identity",
      });
    }
    return streamId;
  }
  const streamId = makeStreamId();
  if (!/^stream_[0-9a-f]{32}$/u.test(streamId)) {
    throw new CommonsError("Relay event stream identity factory returned an invalid id", {
      code: "invalid_event_stream_identity",
    });
  }
  migration.run("event-stream.identity", () =>
    database
      .prepare("INSERT INTO relay_meta(key, value) VALUES(?, ?)")
      .run(EVENT_STREAM_ID_KEY, streamId),
  );
  return streamId;
}

function advanceAuditEventChain(
  database: Database.Database,
  options: {verifyHistory?: boolean} = {},
): RelayEventHashHead {
  const storedHead = relayEventHashHead(database);
  const verifyHistory = options.verifyHistory ?? false;
  if (!storedHead && markerExists(database, EVENT_HASH_CHAIN_MARKER)) {
    throw new CommonsError("Relay audit hash head is missing", {
      code: "relay_audit_chain_invalid",
      remediation: "Restore a verified Relay backup before restarting the service.",
    });
  }
  const existingEventHash = database
    .prepare("SELECT 1 FROM relay_meta WHERE substr(key, 1, ?) = ? LIMIT 1")
    .pluck()
    .get(EVENT_HASH_KEY_PREFIX.length, EVENT_HASH_KEY_PREFIX);
  if (!storedHead && existingEventHash !== undefined) {
    throw new CommonsError("Relay audit hash head is missing from a partially hashed history", {
      code: "relay_audit_chain_invalid",
      remediation: "Restore a verified Relay backup before restarting the service.",
    });
  }
  if (!storedHead && !verifyHistory) {
    throw new CommonsError("Relay audit hash chain is unavailable", {
      code: "relay_audit_chain_invalid",
      remediation: "Restart the Relay so its complete audit history can be verified.",
    });
  }
  const head = storedHead ?? {
    event_id: 0,
    event_hash: EVENT_HASH_GENESIS,
  };
  if (head.event_id === 0 && head.event_hash !== EVENT_HASH_GENESIS) {
    throw new CommonsError("Relay audit hash genesis is invalid", {
      code: "relay_audit_chain_invalid",
      remediation: "Restore a verified Relay backup before restarting the service.",
    });
  }
  if (!verifyHistory && head.event_id > 0) {
    const eventExists = database
      .prepare("SELECT 1 FROM audit_events WHERE event_id = ?")
      .pluck()
      .get(head.event_id);
    const storedHeadHash = database
      .prepare("SELECT value FROM relay_meta WHERE key = ?")
      .pluck()
      .get(`${EVENT_HASH_KEY_PREFIX}${String(head.event_id)}`);
    if (!eventExists || storedHeadHash !== head.event_hash) {
      throw new CommonsError("Relay audit hash head does not match the audit log", {
        code: "relay_audit_chain_invalid",
        details: {event_id: head.event_id},
      });
    }
  }
  const rows = database
    .prepare(
      verifyHistory
        ? "SELECT * FROM audit_events ORDER BY event_id ASC"
        : "SELECT * FROM audit_events WHERE event_id > ? ORDER BY event_id ASC",
    )
    .all(...(verifyHistory ? [] : [head.event_id])) as RelayAuditHashRow[];
  const readHash = database
    .prepare("SELECT value FROM relay_meta WHERE key = ?")
    .pluck();
  const writeHash = database.prepare("INSERT INTO relay_meta(key, value) VALUES(?, ?)");
  const storedHashes = verifyHistory
    ? database
      .prepare("SELECT key, value FROM relay_meta WHERE key LIKE ? ORDER BY key")
      .all(`${EVENT_HASH_KEY_PREFIX}%`) as Array<{key: string; value: string}>
    : [];
  const storedHashByEventId = new Map<number, string>();
  for (const row of storedHashes) {
    const rawEventId = row.key.slice(EVENT_HASH_KEY_PREFIX.length);
    if (!/^[1-9][0-9]*$/u.test(rawEventId)) {
      throw new CommonsError("Relay audit hash metadata is invalid", {
        code: "relay_audit_chain_invalid",
        details: {key: row.key},
        remediation: "Restore a verified Relay backup before restarting the service.",
      });
    }
    const eventId = Number(rawEventId);
    if (!Number.isSafeInteger(eventId)) {
      throw new CommonsError("Relay audit hash event id is invalid", {
        code: "relay_audit_chain_invalid",
        details: {key: row.key},
        remediation: "Restore a verified Relay backup before restarting the service.",
      });
    }
    storedHashByEventId.set(eventId, row.value);
  }
  const observedEventIds = new Set<number>();
  let previousHash = verifyHistory ? EVENT_HASH_GENESIS : head.event_hash;
  let latestEventId = verifyHistory ? 0 : head.event_id;
  let verifiedStoredHeadHash = head.event_id === 0 ? EVENT_HASH_GENESIS : null;
  for (const row of rows) {
    observedEventIds.add(row.event_id);
    const expectedHash = hashAuditEvent(
      previousHash,
      row.event_type,
      relayAuditHashPayload(row),
      row.created_at,
    );
    const key = `${EVENT_HASH_KEY_PREFIX}${String(row.event_id)}`;
    const storedHash = verifyHistory ? storedHashByEventId.get(row.event_id) : readHash.get(key);
    if (storedHash === undefined) {
      if (storedHead && row.event_id <= storedHead.event_id) {
        throw new CommonsError(`Relay audit hash is missing at event ${row.event_id}`, {
          code: "relay_audit_chain_invalid",
          details: {event_id: row.event_id},
          remediation: "Restore a verified Relay backup before restarting the service.",
        });
      }
      writeHash.run(key, expectedHash);
    } else if (storedHash !== expectedHash) {
      throw new CommonsError(`Relay audit hash chain is invalid at event ${row.event_id}`, {
        code: "relay_audit_chain_invalid",
        details: {event_id: row.event_id},
        remediation: "Restore a verified Relay backup before restarting the service.",
      });
    }
    previousHash = expectedHash;
    latestEventId = row.event_id;
    if (row.event_id === head.event_id) verifiedStoredHeadHash = expectedHash;
  }
  if (verifyHistory && storedHead && verifiedStoredHeadHash !== storedHead.event_hash) {
    throw new CommonsError("Relay audit hash head does not match the verified history", {
      code: "relay_audit_chain_invalid",
      details: {event_id: storedHead.event_id},
      remediation: "Restore a verified Relay backup before restarting the service.",
    });
  }
  if (verifyHistory) {
    for (const eventId of storedHashByEventId.keys()) {
      if (!observedEventIds.has(eventId)) {
        throw new CommonsError(`Relay audit hash has no event at ${eventId}`, {
          code: "relay_audit_chain_invalid",
          details: {event_id: eventId},
          remediation: "Restore a verified Relay backup before restarting the service.",
        });
      }
    }
  }
  const nextHead = {event_id: latestEventId, event_hash: previousHash};
  database
    .prepare("INSERT OR REPLACE INTO relay_meta(key, value) VALUES(?, ?)")
    .run(EVENT_HASH_HEAD_KEY, canonicalJson(nextHead));
  return nextHead;
}

function ensureAuditEventChain(
  database: Database.Database,
  migration: MigrationStatementRunner,
): void {
  migration.run("audit-chain.backfill-and-verify", () =>
    advanceAuditEventChain(database, {verifyHistory: true}),
  );
  if (!markerExists(database, EVENT_HASH_CHAIN_MARKER)) {
    migration.run("audit-chain.marker", () =>
      database
        .prepare("INSERT INTO relay_meta(key, value) VALUES(?, ?)")
        .run(EVENT_HASH_CHAIN_MARKER, "applied"),
    );
  }
}

function appendRelayAudit(
  database: Database.Database,
  eventType: string,
  payload: Record<string, unknown>,
  createdAt: string,
  projectId: string | null,
  actorAgentId: string | null,
  resourceId: string | null = null,
): void {
  if (projectId) {
    projectId = resolveProjectId(database, projectId);
    ensureProjectRecord(database, projectId, createdAt);
  }
  const head = advanceAuditEventChain(database);
  const previousHash = head.event_hash;
  if (!/^[0-9a-f]{64}$/u.test(previousHash)) {
    throw new CommonsError("Relay audit hash chain is unavailable", {
      code: "relay_audit_chain_invalid",
    });
  }
  const payloadJson = canonicalJson(payload);
  const eventHash = hashAuditEvent(
    previousHash,
    eventType,
    relayAuditHashPayload({
      project_id: projectId,
      actor_agent_id: actorAgentId,
      resource_id: resourceId,
      payload: payloadJson,
    }),
    createdAt,
  );
  const result = database
    .prepare(
      `INSERT INTO audit_events(
         project_id, event_type, actor_agent_id, resource_id, payload, created_at
       ) VALUES(?, ?, ?, ?, ?, ?)`,
    )
    .run(
      projectId,
      eventType,
      actorAgentId,
      resourceId,
      payloadJson,
      createdAt,
    );
  database
    .prepare("INSERT INTO relay_meta(key, value) VALUES(?, ?)")
    .run(`${EVENT_HASH_KEY_PREFIX}${String(result.lastInsertRowid)}`, eventHash);
  database
    .prepare("INSERT OR REPLACE INTO relay_meta(key, value) VALUES(?, ?)")
    .run(
      EVENT_HASH_HEAD_KEY,
      canonicalJson({event_id: Number(result.lastInsertRowid), event_hash: eventHash}),
    );
}

function parseAuditPayload(value: string): Record<string, unknown> {
  try {
    const payload = JSON.parse(value) as unknown;
    return payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? {...(payload as Record<string, unknown>)}
      : {};
  } catch {
    return {};
  }
}

function agentWithPresence(agent: RelayAgentRecord, now: DateFactory): RelayAgentPresence {
  return {
    ...agent,
    ...relayPresence(agent.status, agent.heartbeat_at, now),
  };
}

function ensureProjects(
  database: Database.Database,
  now: DateFactory,
  migration: MigrationStatementRunner,
): void {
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
    migration.run("projects.upsert", () =>
      upsert.run(
        projectId,
        humanizeProjectId(projectId),
        createdAt,
        lastActivityAt,
        lastActivityAt,
      ),
    );
  }
}

function markerExists(database: Database.Database, key: string): boolean {
  return Boolean(database.prepare("SELECT 1 FROM relay_meta WHERE key = ?").pluck().get(key));
}

function relaySchemaVersion(database: Database.Database): number | null {
  const raw = database
    .prepare("SELECT value FROM relay_meta WHERE key = ?")
    .pluck()
    .get(RELAY_SCHEMA_VERSION_KEY);
  if (raw === undefined) return null;
  const version = Number(raw);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new CommonsError(`invalid Relay schema version: ${String(raw)}`, {
      code: "invalid_schema_version",
    });
  }
  if (version > RELAY_SCHEMA_VERSION) {
    throw new CommonsError(
      `unsupported Relay schema version: ${version} (maximum ${RELAY_SCHEMA_VERSION})`,
      {
        code: "unsupported_schema_version",
        details: {current_version: version, maximum_version: RELAY_SCHEMA_VERSION},
        remediation: "Upgrade agent-commons before opening this Relay database.",
      },
    );
  }
  return version;
}

function ensureMessageAudience(
  database: Database.Database,
  now: DateFactory,
  migration: MigrationStatementRunner,
): void {
  const marker = "message_audience_backfill_v1";
  if (markerExists(database, marker)) return;
  migration.execScript("message-audience.backfill", `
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
  migration.run("message-audience.marker", () =>
    database.prepare("INSERT INTO relay_meta(key, value) VALUES(?, ?)").run(marker, utcTimestamp(now)),
  );
}

function ensureMessageReceipts(
  database: Database.Database,
  now: DateFactory,
  migration: MigrationStatementRunner,
): void {
  const marker = "message_receipts_backfill_v2";
  if (markerExists(database, marker)) return;
  migration.execScript("message-receipts.backfill-direct", `
    INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at)
    SELECT message_id, recipient_agent_id, acked_at
    FROM messages
    WHERE recipient_agent_id IS NOT NULL AND acked_at IS NOT NULL;
  `);
  const broadcasts = database
    .prepare(
      "SELECT message_id, project_id, acked_at FROM messages WHERE recipient_agent_id IS NULL AND acked_at IS NOT NULL",
    )
    .all() as Array<{message_id: string; project_id: string; acked_at: string}>;
  const broadcastByKey = new Map(
    broadcasts.map((message) => [`${message.project_id}\0${message.message_id}`, message]),
  );
  const actorsByMessage = new Map<string, Set<string>>();
  const audits = database
    .prepare(
      `SELECT project_id, actor_agent_id, payload FROM audit_events
       WHERE event_type = 'message.acked' AND actor_agent_id IS NOT NULL`,
    )
    .all() as Array<{project_id: string | null; actor_agent_id: string; payload: string}>;
  for (const audit of audits) {
    if (audit.project_id === null) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(audit.payload);
    } catch {
      continue;
    }
    const messageId = payload !== null && typeof payload === "object"
      ? (payload as {message_id?: unknown}).message_id
      : null;
    if (typeof messageId !== "string") continue;
    const key = `${audit.project_id}\0${messageId}`;
    if (!broadcastByKey.has(key)) continue;
    const actors = actorsByMessage.get(key) ?? new Set<string>();
    actors.add(audit.actor_agent_id);
    actorsByMessage.set(key, actors);
  }
  const matchedMessages = new Set<string>();
  const audience = database
    .prepare(
      `SELECT m.project_id, m.message_id, m.acked_at, a.agent_id
       FROM messages AS m
       JOIN message_audience AS a ON a.message_id = m.message_id
       WHERE m.recipient_agent_id IS NULL AND m.acked_at IS NOT NULL`,
    )
    .all() as Array<{
      project_id: string;
      message_id: string;
      acked_at: string;
      agent_id: string;
    }>;
  const insertReceipt = database.prepare(
    "INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at) VALUES(?, ?, ?)",
  );
  for (const row of audience) {
    const key = `${row.project_id}\0${row.message_id}`;
    if (!actorsByMessage.get(key)?.has(row.agent_id)) continue;
    migration.run("message-receipts.backfill-broadcast", () => {
      insertReceipt.run(row.message_id, row.agent_id, row.acked_at);
    });
    matchedMessages.add(key);
  }
  let uncertainBroadcasts = 0;
  for (const key of broadcastByKey.keys()) {
    if (!matchedMessages.has(key)) {
      uncertainBroadcasts += 1;
    }
  }
  migration.run("message-receipts.marker", () =>
    database.prepare("INSERT INTO relay_meta(key, value) VALUES(?, ?)").run(marker, utcTimestamp(now)),
  );
  if (uncertainBroadcasts > 0) {
    migration.run("message-receipts.record-uncertain", () =>
      database
        .prepare("INSERT OR REPLACE INTO relay_meta(key, value) VALUES(?, ?)")
        .run("uncertain_legacy_broadcast_receipts", String(uncertainBroadcasts)),
    );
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
  migration: MigrationStatementRunner,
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
      migration.run("resources.merge-epoch", () =>
        database
          .prepare(
            "UPDATE resources SET fencing_epoch = ?, updated_at = ? WHERE project_id = ? AND canonical_id = ?",
          )
          .run(epoch, utcTimestamp(now), row.project_id, canonical),
      );
      migration.run("resources.merge-leases", () =>
        database
          .prepare(
            "UPDATE leases SET canonical_resource_id = ? WHERE project_id = ? AND canonical_resource_id = ?",
          )
          .run(canonical, row.project_id, row.canonical_id),
      );
      migration.run("resources.remove-legacy", () =>
        database
          .prepare("DELETE FROM resources WHERE project_id = ? AND canonical_id = ?")
          .run(row.project_id, row.canonical_id),
      );
    } else {
      migration.run("resources.rename-canonical", () =>
        database
          .prepare(
            "UPDATE resources SET canonical_id = ?, updated_at = ? WHERE project_id = ? AND canonical_id = ?",
          )
          .run(canonical, utcTimestamp(now), row.project_id, row.canonical_id),
      );
      migration.run("resources.rename-leases", () =>
        database
          .prepare(
            "UPDATE leases SET canonical_resource_id = ? WHERE project_id = ? AND canonical_resource_id = ?",
          )
          .run(canonical, row.project_id, row.canonical_id),
      );
    }
  }
}

export function openRelayStore(options: OpenRelayStoreOptions): RelayStore {
  ensureBaseDirectories(options.paths);
  const path = options.databasePath ?? options.paths.relayDatabase;
  const now = options.now ?? (() => new Date());
  const nowSeconds = options.nowSeconds ?? (() => now().getTime() / 1_000);
  const makeId = options.makeId ?? ((prefix: CommonsIdPrefix) => makeCommonsId(prefix));
  const makeStreamId = options.makeStreamId
    ?? (() => `stream_${randomUUID().replaceAll("-", "").toLowerCase()}`);
  const randomIndex = options.randomIndex ?? randomInt;
  const requireUserPrefix = options.requireUserPrefix ?? true;
  const backupMaxAgeSeconds = options.backupMaxAgeSeconds ?? 86_400;
  if (
    !Number.isSafeInteger(backupMaxAgeSeconds) ||
    backupMaxAgeSeconds < 60 ||
    backupMaxAgeSeconds > 31_536_000
  ) {
    throw new CommonsError("Relay backup maximum age must be between 60 and 31536000 seconds", {
      code: "invalid_backup_policy",
    });
  }
  const maintenanceLock = openSqliteMaintenanceLock(
    path,
    "shared",
    options.maintenanceLockTimeoutMilliseconds,
  );
  let guarded: ReturnType<typeof openPrivateSqliteDatabase>;
  try {
    guarded = openPrivateSqliteDatabase(path, {timeout: 30_000}, "Commons Relay database");
  } catch (error: unknown) {
    maintenanceLock.close();
    throw error;
  }
  const database = guarded.database;
  let eventStreamId = "";
  try {
    withFileLockAcquisitionMutex(
      `${path}.startup-mutex.db`,
      () => {
        guarded.verify();
        database.pragma("busy_timeout = 30000");
        database.pragma("foreign_keys = ON");
        database.pragma("journal_mode = WAL");
        guarded.verify();
        const migration = createMigrationStatementRunner({
          database,
          store: "relay",
          faultInjector: options.migrationFaultInjector,
        });
        database
          .transaction(() => {
            migration.execScript("base-schema", RELAY_SCHEMA);
            relaySchemaVersion(database);
            eventStreamId = ensureEventStreamIdentity(database, migration, makeStreamId);
            ensureAgentColumns(database, migration);
            ensureMessageColumns(database, migration);
            ensureMessageAudience(database, now, migration);
            ensureMessageReceipts(database, now, migration);
            ensureProjects(database, now, migration);
            normalizeExistingResources(database, now, nowSeconds, migration);
            ensureAuditEventChain(database, migration);
            migration.run("schema-version", () =>
              database
                .prepare("INSERT OR REPLACE INTO relay_meta(key, value) VALUES(?, ?)")
                .run(RELAY_SCHEMA_VERSION_KEY, String(RELAY_SCHEMA_VERSION)),
            );
          })
          .immediate();
        guarded.verify();
      },
      30_000,
    );
  } catch (error: unknown) {
    try {
      database.close();
    } finally {
      maintenanceLock.close();
    }
    throw error;
  }
  if (!eventStreamId) {
    try {
      database.close();
    } finally {
      maintenanceLock.close();
    }
    throw new CommonsError("Relay event stream identity was not initialized", {
      code: "invalid_event_stream_identity",
    });
  }

  let closed = false;
  function generateContactCode(projectId: string): string {
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      let code = "";
      for (let index = 0; index < 6; index += 1) {
        const selected = randomIndex(alphabet.length);
        if (!Number.isInteger(selected) || selected < 0 || selected >= alphabet.length) {
          throw new RelayError("contact code random source returned an invalid index");
        }
        code += alphabet[selected];
      }
      const exists = database
        .prepare("SELECT 1 FROM agents WHERE project_id = ? AND contact_code = ?")
        .pluck()
        .get(projectId, code);
      if (!exists) return code;
    }
    throw new RelayError("unable to allocate unique contact code");
  }

  function suggestedHandles(projectId: string, handle: string, count = 3): string[] {
    const suggestions: string[] = [];
    for (let suffix = 2; suggestions.length < count && suffix < 1_000; suffix += 1) {
      const suffixText = `-${suffix}`;
      const maximum = Math.max(1, 48 - Array.from(suffixText).length);
      const candidate = `${Array.from(handle).slice(0, maximum).join("")}${suffixText}`;
      const exists = database
        .prepare("SELECT 1 FROM agents WHERE project_id = ? AND handle = ?")
        .pluck()
        .get(projectId, candidate);
      if (!exists) suggestions.push(candidate);
    }
    return suggestions;
  }

  const registerAgent = database.transaction((payload: RelayAgentPayload): RelayAgentRecord => {
    const projectId = resolveProjectId(database, required(payload, "project_id"));
    const agentId = payload["agent_id"] ? String(payload["agent_id"]) : makeId("agent");
    const runtime = normalizeRegisteredRuntime(payload["runtime"]);
    const requestedHandle = normalizeRelayHandle(payload["handle"]);
    const requestedCode = normalizeContactCode(payload["contact_code"]);
    const timestamp = utcTimestamp(now);
    const existing = database
      .prepare(
        `SELECT registered_at, handle, contact_code, name, user_name, user_slug, host
         FROM agents WHERE project_id = ? AND agent_id = ?`,
      )
      .get(projectId, agentId) as
      | Pick<
          RelayAgentRecord,
          "registered_at" | "handle" | "contact_code" | "name" | "user_name" | "user_slug" | "host"
        >
      | undefined;

    const suppliedUserName = payload["user_name"];
    let profile: UserProfile | null = null;
    if (suppliedUserName) {
      try {
        profile = profileFromName(String(suppliedUserName), "relay-request");
      } catch (error: unknown) {
        if (error instanceof CommonsError) {
          throw new RelayError(error.message, {
            code: error.code,
            details: error.details,
            ...(error.remediation === undefined ? {} : {remediation: error.remediation}),
            cause: error,
          });
        }
        throw error;
      }
      if (existing?.user_slug && profile.slug !== existing.user_slug) {
        throw new RelayError("Agent is already attributed to a different Commons user", {
          code: "agent_user_identity_conflict",
          details: {
            project_id: projectId,
            agent_id: agentId,
            existing_user_slug: existing.user_slug,
            requested_user_slug: profile.slug,
          },
          remediation: "Register a new Agent id instead of changing the human owner of an existing Agent.",
        });
      }
    } else if (existing?.user_name && existing.user_slug) {
      profile = {
        configured: true,
        name: existing.user_name,
        slug: existing.user_slug,
        source: "relay-record",
      };
    } else if (!existing && requireUserPrefix) {
      throw new RelayError("Commons user name is required for new Agent registration", {
        code: "user_name_required",
        remediation:
          'Ask the user for their name, run commons user set --name "<name>", then register the Agent again.',
      });
    }

    const handle = requestedHandle ?? existing?.handle ?? null;
    let userName: string | null;
    let userSlug: string | null;
    let name: string | null;
    if (profile) {
      if (!handle) {
        throw new RelayError("A user-prefixed Agent handle is required", {
          code: "agent_handle_required",
          details: {required_prefix: `${profile.slug}-`},
          remediation: "Register with --handle <user-name>-<agent-name>.",
        });
      }
      if (Array.from(handle).length > MAX_AGENT_HANDLE_LENGTH) {
        throw new RelayError("Agent handle is too long", {
          code: "invalid_agent_handle",
          details: {maximum_length: MAX_AGENT_HANDLE_LENGTH},
          remediation: `Use a handle no longer than ${MAX_AGENT_HANDLE_LENGTH} characters.`,
        });
      }
      if (!handleHasUserPrefix(handle, profile.slug)) {
        throw new RelayError("Agent handle must begin with the Commons user prefix", {
          code: "agent_handle_user_prefix_required",
          details: {handle, required_prefix: `${profile.slug}-`},
          remediation:
            'Run commons user set --name "<name>" locally and let the Commons CLI generate the prefixed handle.',
        });
      }
      userName = profile.name;
      userSlug = profile.slug;
      const proposedName = payload["name"] || existing?.name || handle;
      name = qualifyName(profile, String(proposedName));
    } else {
      userName = null;
      userSlug = null;
      const proposedName = payload["name"] || existing?.name;
      name = proposedName ? String(proposedName) : null;
    }

    if (handle) {
      const owner = database
        .prepare(
          "SELECT agent_id FROM agents WHERE project_id = ? AND handle = ? AND agent_id != ?",
        )
        .get(projectId, handle, agentId) as {agent_id: string} | undefined;
      if (owner) {
        throw new RelayDenied(
          "agent handle already in use",
          {
            project_id: projectId,
            handle,
            agent_id: owner.agent_id,
            suggested_handles: suggestedHandles(projectId, handle),
          },
          "agent_handle_conflict",
        );
      }
    }
    if (requestedCode) {
      const owner = database
        .prepare(
          "SELECT agent_id FROM agents WHERE project_id = ? AND contact_code = ? AND agent_id != ?",
        )
        .get(projectId, requestedCode, agentId) as {agent_id: string} | undefined;
      if (owner) {
        throw new RelayDenied("agent contact code already in use", {
          project_id: projectId,
          contact_code: requestedCode,
          agent_id: owner.agent_id,
        });
      }
    }

    const registeredAt = existing?.registered_at ?? timestamp;
    const contactCode = requestedCode ?? existing?.contact_code ?? generateContactCode(projectId);
    const requestedHost = String(payload["host"] ?? "").trim() || null;
    if (
      requestedHost &&
      (Array.from(requestedHost).length > 128 ||
        Array.from(requestedHost).some((character) => character.codePointAt(0)! < 32))
    ) {
      throw new RelayError("invalid Agent device name", {
        code: "invalid_agent_host",
        remediation: "Use a printable device name no longer than 128 characters.",
      });
    }
    const host = requestedHost ?? existing?.host ?? null;
    const workspace = payload["workspace"] == null ? null : String(payload["workspace"]);
    const taskId = payload["task_id"] == null ? null : String(payload["task_id"]);
    database
      .prepare(
        `INSERT INTO agents(
          project_id, agent_id, handle, contact_code, name, user_name, user_slug,
          runtime, host, workspace, task_id, status, registered_at, heartbeat_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, ?)
        ON CONFLICT(project_id, agent_id) DO UPDATE SET
          handle = excluded.handle,
          contact_code = excluded.contact_code,
          name = excluded.name,
          user_name = excluded.user_name,
          user_slug = excluded.user_slug,
          runtime = excluded.runtime,
          host = excluded.host,
          workspace = excluded.workspace,
          task_id = excluded.task_id,
          status = 'online',
          heartbeat_at = excluded.heartbeat_at`,
      )
      .run(
        projectId,
        agentId,
        handle,
        contactCode,
        name,
        userName,
        userSlug,
        runtime,
        host,
        workspace,
        taskId,
        registeredAt,
        timestamp,
      );
    appendRelayAudit(
      database,
      "agent.registered",
      {
        agent_id: agentId,
        runtime,
        handle,
        contact_code: contactCode,
        user_name: userName,
        user_slug: userSlug,
        host,
      },
      utcTimestamp(now),
      projectId,
      agentId,
    );
    return database
      .prepare("SELECT * FROM agents WHERE project_id = ? AND agent_id = ?")
      .get(projectId, agentId) as RelayAgentRecord;
  });

  const heartbeatAgent = database.transaction((payload: RelayAgentPayload): RelayAgentPresence => {
    const projectId = resolveProjectId(database, required(payload, "project_id"));
    const agentId = required(payload, "agent_id");
    const status = payload["status"] ? String(payload["status"]) : "online";
    if (!new Set(["online", "busy", "idle", "offline"]).has(status)) {
      throw new RelayError("invalid agent status", {code: "invalid_agent_status"});
    }
    const existing = database
      .prepare("SELECT * FROM agents WHERE project_id = ? AND agent_id = ?")
      .get(projectId, agentId) as RelayAgentRecord | undefined;
    if (!existing) throw new RelayError(`unknown agent: ${agentId}`, {code: "agent_not_found"});
    const timestamp = utcTimestamp(now);
    database
      .prepare(
        "UPDATE agents SET heartbeat_at = ?, status = ? WHERE project_id = ? AND agent_id = ?",
      )
      .run(timestamp, status, projectId, agentId);
    if (existing.status !== status) {
      appendRelayAudit(
        database,
        "agent.status_changed",
        {agent_id: agentId, from: existing.status, to: status},
        utcTimestamp(now),
        projectId,
        agentId,
      );
    }
    const updated = database
      .prepare("SELECT * FROM agents WHERE project_id = ? AND agent_id = ?")
      .get(projectId, agentId) as RelayAgentRecord;
    return agentWithPresence(updated, now);
  });

  const messages = createRelayMessageOperations({
    database,
    now,
    makeId,
    resolveProjectId: (projectId) => resolveProjectId(database, projectId),
    appendAudit: (eventType, payload, createdAt, projectId, actorAgentId) =>
      appendRelayAudit(
        database,
        eventType,
        payload,
        createdAt,
        projectId,
        actorAgentId,
      ),
  });
  const leases = createRelayLeaseOperations({
    database,
    clock: () => {
      const date = now();
      const seconds = options.nowSeconds ? options.nowSeconds() : date.getTime() / 1_000;
      if (!Number.isFinite(seconds)) {
        throw new RelayError("clock returned an invalid Unix timestamp");
      }
      return {timestamp: utcTimestamp(() => date), seconds};
    },
    makeId,
    resolveProjectId: (projectId) => resolveProjectId(database, projectId),
    appendAudit: (eventType, payload, createdAt, projectId, actorAgentId, resourceId) =>
      appendRelayAudit(
        database,
        eventType,
        payload,
        createdAt,
        projectId,
        actorAgentId,
        resourceId,
      ),
  });
  const tasks = createRelayTaskOperations({
    database,
    now,
    makeId,
    resolveProjectId: (projectId) => resolveProjectId(database, projectId),
    appendAudit: (eventType, payload, createdAt, projectId, actorAgentId) =>
      appendRelayAudit(database, eventType, payload, createdAt, projectId, actorAgentId),
  });
  const consoleOperations = createRelayConsoleOperations({
    database,
    now,
    nowSeconds,
    resolveProjectId: (projectId) => resolveProjectId(database, projectId),
  });

  function eventHashForId(eventId: number): string | null {
    const value = database
      .prepare("SELECT value FROM relay_meta WHERE key = ?")
      .pluck()
      .get(`${EVENT_HASH_KEY_PREFIX}${String(eventId)}`);
    return value === undefined ? null : String(value);
  }

  function requiredEventHashForId(eventId: number): string {
    const eventHash = eventHashForId(eventId);
    if (!/^[0-9a-f]{64}$/u.test(eventHash ?? "")) {
      throw new CommonsError(`Relay audit hash is unavailable for event ${eventId}`, {
        code: "relay_audit_chain_invalid",
        details: {event_id: eventId},
      });
    }
    return eventHash!;
  }

  function eventStreamDescriptor(projectId: string): RelayEventStreamDescriptor {
    const latestEventId = database
      .prepare(
        "SELECT event_id FROM audit_events WHERE project_id = ? ORDER BY event_id DESC LIMIT 1",
      )
      .pluck()
      .get(projectId);
    const eventId = latestEventId === undefined ? 0 : Number(latestEventId);
    const eventHash = eventId === 0 ? null : requiredEventHashForId(eventId);
    return {
      stream_id: eventStreamId,
      latest_event_id: eventId,
      latest_event_hash: eventHash,
    };
  }

  function eventStreamResetRequired(
    projectId: string,
    reason: string,
  ): never {
    throw new RelayDenied(
      "Relay event cursor must be reset before this subscription can resume",
      {project_id: projectId, reason, ...eventStreamDescriptor(projectId)},
      "event_stream_reset_required",
    );
  }

  function validateEventCursor(
    projectId: string,
    eventId: number,
    streamId: string | null,
    eventHash: string | null,
  ): RelayEventStreamDescriptor {
    if (!Number.isSafeInteger(eventId) || eventId < 0) {
      throw new RelayError("invalid event cursor", {code: "invalid_event_cursor"});
    }
    if (streamId !== null && !/^stream_[0-9a-f]{32}$/u.test(streamId)) {
      throw new RelayError("invalid event stream identity", {
        code: "invalid_event_cursor_binding",
      });
    }
    if (eventHash !== null && !/^[0-9a-f]{64}$/u.test(eventHash)) {
      throw new RelayError("invalid event cursor hash", {
        code: "invalid_event_cursor_binding",
      });
    }
    if (streamId !== null && streamId !== eventStreamId) {
      eventStreamResetRequired(projectId, "stream_identity_changed");
    }
    if (eventId === 0) {
      if (eventHash !== null) eventStreamResetRequired(projectId, "zero_cursor_has_hash");
      return eventStreamDescriptor(projectId);
    }
    if (streamId === null || eventHash === null) {
      eventStreamResetRequired(projectId, "cursor_binding_missing");
    }
    const eventExists = database
      .prepare(
        "SELECT 1 FROM audit_events WHERE project_id = ? AND event_id = ?",
      )
      .pluck()
      .get(projectId, eventId);
    if (!eventExists) eventStreamResetRequired(projectId, "cursor_event_missing");
    if (eventHashForId(eventId) !== eventHash) {
      eventStreamResetRequired(projectId, "cursor_history_diverged");
    }
    return eventStreamDescriptor(projectId);
  }

  function operationalStatus(): RelayOperationalStatus {
    const expected = [...RELAY_MIGRATION_MARKERS];
    try {
      database.prepare("SELECT 1").pluck().get();
      const markerRows = database
        .prepare(
          `SELECT key, value FROM relay_meta
           WHERE key IN (${expected.map(() => "?").join(", ")})`,
        )
        .all(...expected) as Array<{key: string; value: string}>;
      const appliedSet = new Set(markerRows.map((row) => row.key));
      const applied = expected.filter((marker) => appliedSet.has(marker));
      const pending = expected.filter((marker) => !appliedSet.has(marker));
      const currentVersion = relaySchemaVersion(database);
      const uncertainRaw = database
        .prepare("SELECT value FROM relay_meta WHERE key = 'uncertain_legacy_broadcast_receipts'")
        .pluck()
        .get();
      const uncertain = uncertainRaw === undefined ? 0 : Number(uncertainRaw);
      const journalMode = String(database.pragma("journal_mode", {simple: true}));
      const foreignKeys = Number(database.pragma("foreign_keys", {simple: true})) === 1;
      const busyTimeout = Number(database.pragma("busy_timeout", {simple: true}));
      const configurationValid =
        journalMode.toLowerCase() === "wal" && foreignKeys && busyTimeout === 30_000;
      const migrationsComplete =
        currentVersion === RELAY_SCHEMA_VERSION && pending.length === 0;
      const lastBackupRaw = database
        .prepare("SELECT value FROM relay_meta WHERE key = 'last_verified_backup_at'")
        .pluck()
        .get();
      const lastBackup = lastBackupRaw === undefined ? null : String(lastBackupRaw);
      const lastBackupMilliseconds = lastBackup === null ? Number.NaN : Date.parse(lastBackup);
      const backupAgeSeconds = Number.isFinite(lastBackupMilliseconds)
        ? Math.max(0, Math.floor((now().getTime() - lastBackupMilliseconds) / 1_000))
        : null;
      const backupState = lastBackup === null
        ? "missing"
        : backupAgeSeconds === null
          ? "unknown"
          : backupAgeSeconds <= backupMaxAgeSeconds
            ? "current"
            : "stale";
      return {
        ready: configurationValid && migrationsComplete,
        reason: !migrationsComplete
          ? "migration_incomplete"
          : configurationValid
            ? null
            : "database_configuration_invalid",
        database: {
          journal_mode: journalMode,
          foreign_keys: foreignKeys,
          busy_timeout_ms: busyTimeout,
        },
        migrations: {
          expected_version: RELAY_SCHEMA_VERSION,
          current_version: currentVersion,
          expected,
          applied,
          pending,
          uncertain_legacy_broadcast_receipts:
            Number.isSafeInteger(uncertain) && uncertain >= 0 ? uncertain : null,
        },
        backup: {
          state: backupState,
          last_success_at: backupAgeSeconds === null ? null : lastBackup,
          age_seconds: backupAgeSeconds,
          max_age_seconds: backupMaxAgeSeconds,
        },
      };
    } catch {
      return {
        ready: false,
        reason: "database_unavailable",
        database: {journal_mode: null, foreign_keys: null, busy_timeout_ms: null},
        migrations: {
          expected_version: RELAY_SCHEMA_VERSION,
          current_version: null,
          expected,
          applied: [],
          pending: expected,
          uncertain_legacy_broadcast_receipts: null,
        },
        backup: {
          state: "unknown",
          last_success_at: null,
          age_seconds: null,
          max_age_seconds: backupMaxAgeSeconds,
        },
      };
    }
  }

  return {
    path,
    journalMode: () => String(database.pragma("journal_mode", {simple: true})),
    foreignKeysEnabled: () => Number(database.pragma("foreign_keys", {simple: true})) === 1,
    busyTimeoutMilliseconds: () => Number(database.pragma("busy_timeout", {simple: true})),
    integrityCheck: () => String(database.pragma("integrity_check", {simple: true})),
    operationalStatus,
    backup: async (destination) => {
      const verifiedAt = utcTimestamp(now);
      const result = await replaceSqliteBackupAtomically({
        source: path,
        destination,
        copyTo: (temporary) => database.backup(temporary),
        prepare: (backup) => {
          backup
            .prepare("INSERT OR REPLACE INTO relay_meta(key, value) VALUES(?, ?)")
            .run("last_verified_backup_at", verifiedAt);
        },
        ...(options.backupFaultInjector
          ? {faultInjector: options.backupFaultInjector}
          : {}),
      });
      database
        .prepare("INSERT OR REPLACE INTO relay_meta(key, value) VALUES(?, ?)")
        .run("last_verified_backup_at", verifiedAt);
      return result;
    },
    registerAgent: (payload) => registerAgent.immediate(payload),
    heartbeatAgent: (payload) => heartbeatAgent.immediate(payload),
    listAgents: (projectId) => {
      projectId = resolveProjectId(database, projectId);
      return (
        database
          .prepare("SELECT * FROM agents WHERE project_id = ? ORDER BY heartbeat_at DESC")
          .all(projectId) as RelayAgentRecord[]
      ).map((agent) => agentWithPresence(agent, now));
    },
    ...messages,
    ...leases,
    ...tasks,
    ...consoleOperations,
    eventsAfter: (projectId, afterEventId, limit = 100) => {
      projectId = resolveProjectId(database, projectId);
      const effectiveLimit = Math.max(1, Math.min(Math.trunc(limit), 500));
      const rows = database
        .prepare(
          `SELECT audit_events.*, agents.handle AS actor_handle, agents.runtime AS actor_runtime
           FROM audit_events
           LEFT JOIN agents
             ON agents.project_id = audit_events.project_id
            AND agents.agent_id = audit_events.actor_agent_id
           WHERE audit_events.project_id = ? AND audit_events.event_id > ?
           ORDER BY audit_events.event_id ASC
           LIMIT ?`,
        )
        .all(projectId, afterEventId, effectiveLimit) as Array<
        RelayAuditHashRow & {actor_handle: string | null; actor_runtime: string | null}
      >;
      return rows.map((event): RelayEvent => ({
        event_id: event.event_id,
        project_id: event.project_id,
        event_type: event.event_type,
        actor_agent_id: event.actor_agent_id,
        actor_handle: event.actor_handle,
        actor_runtime: event.actor_runtime,
        resource_id: event.resource_id,
        payload: parseAuditPayload(event.payload),
        stream_id: eventStreamId,
        event_hash: requiredEventHashForId(event.event_id),
        created_at: event.created_at,
      }));
    },
    eventStreamDescriptor: (projectId) =>
      eventStreamDescriptor(resolveProjectId(database, projectId)),
    validateEventCursor: (projectId, eventId, streamId, eventHash) =>
      validateEventCursor(resolveProjectId(database, projectId), eventId, streamId, eventHash),
    status: (projectId) => {
      projectId = resolveProjectId(database, projectId);
      return {
        ok: true,
        service: "commons-relay",
        protocol_version: 1,
        project_id: projectId,
        agents: Number(
          database
            .prepare("SELECT COUNT(*) FROM agents WHERE project_id = ?")
            .pluck()
            .get(projectId),
        ),
        active_leases: Number(
          database
            .prepare(
              "SELECT COUNT(*) FROM leases WHERE project_id = ? AND state = 'active' AND expires_at > ?",
            )
            .pluck()
            .get(projectId, nowSeconds()),
        ),
        event_stream: eventStreamDescriptor(projectId),
        features: {
          inbox_envelope: true,
          message_audience: true,
          message_receipts: true,
          sequence_cursor: true,
          fenced_release: true,
          fenced_renewal: true,
          remote_tasks: true,
          durable_events: true,
          sse_events: true,
          bound_event_cursors: true,
          console: true,
        },
        security_model: {
          authentication: "shared_bearer_token",
          actor_bound: false,
          project_authorization: "trusted_team_namespace",
          trust_boundary: "single_trusted_team",
        },
      };
    },
    close: () => {
      if (closed) return;
      closed = true;
      try {
        database.close();
      } finally {
        maintenanceLock.close();
      }
    },
  };
}
