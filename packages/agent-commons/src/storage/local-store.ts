import Database from "better-sqlite3";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson, hashAuditEvent, makeCommonsId, utcTimestamp} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import {withFileLockAcquisitionMutex} from "../process/file-lock-mutex.js";
import {openPrivateSqliteDatabase} from "../process/private-sqlite.js";
import {
  appendLocalAuditAttributionTail,
  createLocalAuditOperations,
  reconcileLocalAuditAttributions,
} from "./local-audit.js";
import type {LocalAuditOperations} from "./local-audit.js";
import {createLocalOutboxOperations} from "./local-outbox.js";
import type {LocalOutboxOperations} from "./local-outbox.js";
import {createLocalOperationOperations} from "./local-operations.js";
import type {LocalOperationOperations} from "./local-operations.js";
import {createLocalArtifactOperations} from "./local-artifacts.js";
import type {LocalArtifactOperations} from "./local-artifacts.js";
import {createLocalMessageOperations, reconcileLocalMessageExtensions} from "./local-messages.js";
import type {LocalMessageOperations} from "./local-messages.js";
import {createLocalPlanOperations} from "./local-plans.js";
import type {LocalPlanOperations} from "./local-plans.js";
import {createLocalResourceOperations} from "./local-resources.js";
import type {LocalResourceOperations} from "./local-resources.js";
import {createMigrationStatementRunner} from "./migration-runner.js";
import type {MigrationFaultInjector, MigrationStatementRunner} from "./migration-runner.js";
import {replaceSqliteBackupAtomically} from "./sqlite-backup.js";
import type {SqliteBackupFaultInjector} from "./sqlite-backup.js";
import {
  LOCAL_EXTENSION_MIGRATIONS,
  LOCAL_EXTENSION_SCHEMA_COLUMNS,
  LOCAL_EXTENSION_SCHEMA_VERSION,
  LOCAL_SCHEMA,
  LOCAL_SCHEMA_COLUMNS,
  LOCAL_SCHEMA_VERSION,
} from "./local-schema.js";
import {createLocalTaskOperations} from "./local-tasks.js";
import type {LocalTaskOperations} from "./local-tasks.js";

export interface OpenLocalStoreOptions {
  paths: CommonsPaths;
  now?: () => Date;
  nowSeconds?: () => number;
  makeId?: (prefix: CommonsIdPrefix) => string;
  migrationFaultInjector?: MigrationFaultInjector;
  backupFaultInjector?: SqliteBackupFaultInjector;
}

export interface LocalAgentRecord {
  agent_id: string;
  name: string | null;
  runtime: string;
  runtime_version: string | null;
  host: string | null;
  pid: number | null;
  workspace: string | null;
  repo: string | null;
  branch: string | null;
  task_id: string | null;
  capabilities: string;
  status: string;
  registered_at: string;
  heartbeat_at: string;
  stale_after_seconds: number;
}

export interface LocalTaskRecord {
  task_id: string;
  title: string;
  status: string;
  owner_agent_id: string | null;
  summary: string | null;
  created_at: string;
  updated_at: string;
}

export interface PersistAgentRegistration {
  agent: LocalAgentRecord;
  task?: LocalTaskRecord;
  audit_created_at: string;
}

export interface LocalAuditEvent {
  event_id: number;
  event_type: string;
  actor_agent_id: string | null;
  task_id: string | null;
  resource_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
  event_hash: string;
}

export interface LocalAgentMutation {
  agent: LocalAgentRecord;
  audit: LocalAuditEvent;
  task?: LocalTaskRecord;
}

export interface LocalStatus {
  version: string;
  agents: LocalAgentRecord[];
  tasks: Array<Record<string, unknown>>;
  active_leases: Array<Record<string, unknown>>;
  unread_messages: Array<Record<string, unknown>>;
  recent_events: Array<Record<string, unknown>>;
}

export interface LocalStore extends LocalArtifactOperations, LocalAuditOperations, LocalMessageOperations, LocalOperationOperations, LocalOutboxOperations, LocalPlanOperations, LocalResourceOperations, LocalTaskOperations {
  readonly path: string;
  schemaVersion(): number;
  extensionSchemaVersion(): number;
  journalMode(): string;
  foreignKeysEnabled(): boolean;
  busyTimeoutMilliseconds(): number;
  integrityCheck(): string;
  backup(destination: string): Promise<void>;
  registerAgent(input: PersistAgentRegistration): LocalAgentMutation;
  heartbeatAgent(
    agentId: string,
    status: string | undefined,
    heartbeatAt: string,
    auditCreatedAt: string,
  ): LocalAgentMutation;
  unregisterAgent(agentId: string, heartbeatAt: string, auditCreatedAt: string): LocalAgentMutation;
  listAgents(): LocalAgentRecord[];
  findAgent(agentId: string): LocalAgentRecord | null;
  currentStatus(version: string): LocalStatus;
  close(): void;
}

interface SchemaVersionRow {
  value: string;
}

interface TableInfoRow {
  name: string;
}

interface AuditHashRow {
  event_hash: string;
}

function tableExists(database: Database.Database, name: string): boolean {
  return Boolean(
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .pluck()
      .get(name),
  );
}

function readSchemaVersion(database: Database.Database): number | null {
  if (!tableExists(database, "schema_meta")) return null;
  const row = database
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as SchemaVersionRow | undefined;
  if (!row) return null;
  const version = Number(row.value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new CommonsError(`invalid Commons database schema version: ${row.value}`, {
      code: "invalid_schema_version",
      details: {value: row.value},
      remediation: "Restore a verified backup or repair schema_meta before retrying.",
    });
  }
  return version;
}

function readExtensionSchemaVersion(database: Database.Database): number | null {
  if (!tableExists(database, "schema_meta")) return null;
  const row = database
    .prepare("SELECT value FROM schema_meta WHERE key = 'typescript_schema_version'")
    .get() as SchemaVersionRow | undefined;
  if (!row) return null;
  const version = Number(row.value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new CommonsError(`invalid TypeScript extension schema version: ${row.value}`, {
      code: "invalid_typescript_schema_version",
      details: {value: row.value},
      remediation: "Restore a verified backup or repair schema_meta before retrying.",
    });
  }
  return version;
}

function verifyTableColumns(
  database: Database.Database,
  schema: Readonly<Record<string, readonly string[]>>,
): void {
  for (const [table, expectedColumns] of Object.entries(schema)) {
    if (!tableExists(database, table)) {
      throw new CommonsError(`Commons database is missing required table: ${table}`, {
        code: "incompatible_database_schema",
        details: {table},
      });
    }
    const actualColumns = (
      database.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as TableInfoRow[]
    ).map((column) => column.name);
    if (
      actualColumns.length !== expectedColumns.length ||
      actualColumns.some((column, index) => column !== expectedColumns[index])
    ) {
      throw new CommonsError(`Commons database table has incompatible columns: ${table}`, {
        code: "incompatible_database_schema",
        details: {table, expected_columns: expectedColumns, actual_columns: actualColumns},
        remediation: "Restore a verified Python 0.4.x backup before retrying the TypeScript CLI.",
      });
    }
  }
}

function verifySchema(database: Database.Database): void {
  verifyTableColumns(database, LOCAL_SCHEMA_COLUMNS);
  verifyTableColumns(database, LOCAL_EXTENSION_SCHEMA_COLUMNS);
}

function applyExtensionMigrations(
  database: Database.Database,
  existingVersion: number | null,
  migrationRunner: MigrationStatementRunner,
): void {
  let version = existingVersion ?? 0;
  for (const migration of LOCAL_EXTENSION_MIGRATIONS) {
    migrationRunner.execScript(`extension-v${String(migration.version)}`, migration.sql);
    if (migration.version > version) {
      if (migration.version !== version + 1) {
        throw new CommonsError("TypeScript extension migration ledger is not contiguous", {
          code: "invalid_migration_ledger",
          details: {current_version: version, next_version: migration.version},
        });
      }
      migrationRunner.run(`extension-v${String(migration.version)}.schema-version`, () =>
        database
          .prepare(
            "INSERT OR REPLACE INTO schema_meta(key, value) VALUES('typescript_schema_version', ?)",
          )
          .run(String(migration.version)),
      );
      version = migration.version;
    }
  }
}

function appendAuditEvent(
  database: Database.Database,
  eventType: string,
  payload: Record<string, unknown>,
  createdAt: string,
  actorAgentId: string | null,
  taskId: string | null = null,
  resourceId: string | null = null,
): LocalAuditEvent {
  const previous = database
    .prepare("SELECT event_hash FROM audit_events ORDER BY event_id DESC LIMIT 1")
    .get() as AuditHashRow | undefined;
  const previousHash = previous?.event_hash ?? "0".repeat(64);
  const eventHash = hashAuditEvent(previousHash, eventType, payload, createdAt);
  const result = database
    .prepare(
      `INSERT INTO audit_events(
        event_type, actor_agent_id, task_id, resource_id, payload, prev_hash, event_hash, created_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      eventType,
      actorAgentId,
      taskId,
      resourceId,
      canonicalJson(payload),
      previousHash,
      eventHash,
      createdAt,
    );
  database.prepare("INSERT INTO event_outbox(event_id) VALUES(?)").run(result.lastInsertRowid);
  appendLocalAuditAttributionTail(database);
  return {
    event_id: Number(result.lastInsertRowid),
    event_type: eventType,
    actor_agent_id: actorAgentId,
    task_id: taskId,
    resource_id: resourceId,
    payload,
    created_at: createdAt,
    event_hash: eventHash,
  };
}

export function openLocalStore(options: OpenLocalStoreOptions): LocalStore {
  ensureBaseDirectories(options.paths);
  let openedDatabase: ReturnType<typeof openPrivateSqliteDatabase> | null = null;
  withFileLockAcquisitionMutex(
    `${options.paths.localDatabase}.startup-mutex.db`,
    () => {
      const guarded = openPrivateSqliteDatabase(
        options.paths.localDatabase,
        {timeout: 30_000},
        "Commons local database",
      );
      const database = guarded.database;
      try {
        guarded.verify();
        const existingVersion = readSchemaVersion(database);
        const existingExtensionVersion = readExtensionSchemaVersion(database);
        const messageExtensionTriggerCount = Number(
          database
            .prepare(
              `SELECT COUNT(*) FROM sqlite_master
               WHERE type = 'trigger' AND name IN (?, ?)`,
            )
            .pluck()
            .get("commons_ts_message_insert", "commons_ts_message_ack"),
        );
        if (existingVersion !== null && existingVersion > LOCAL_SCHEMA_VERSION) {
          throw new CommonsError(
            `Commons database schema ${existingVersion} is newer than supported schema ${LOCAL_SCHEMA_VERSION}`,
            {
              code: "unsupported_schema_version",
              details: {
                database: options.paths.localDatabase,
                supported: LOCAL_SCHEMA_VERSION,
                actual: existingVersion,
              },
              remediation: "Upgrade agent-commons before opening this database.",
            },
          );
        }
        if (
          existingExtensionVersion !== null
          && existingExtensionVersion > LOCAL_EXTENSION_SCHEMA_VERSION
        ) {
          throw new CommonsError(
            `TypeScript extension schema ${existingExtensionVersion} is newer than supported schema ${LOCAL_EXTENSION_SCHEMA_VERSION}`,
            {
              code: "unsupported_typescript_schema_version",
              details: {
                database: options.paths.localDatabase,
                supported: LOCAL_EXTENSION_SCHEMA_VERSION,
                actual: existingExtensionVersion,
              },
              remediation: "Upgrade agent-commons before opening this database.",
            },
          );
        }
        database.pragma("foreign_keys = ON");
        database.pragma("journal_mode = WAL");
        database.pragma("busy_timeout = 5000");
        guarded.verify();
        const migrationRunner = createMigrationStatementRunner({
          database,
          store: "local",
          faultInjector: options.migrationFaultInjector,
        });
        database
          .transaction(() => {
            migrationRunner.execScript("base-schema", LOCAL_SCHEMA);
            migrationRunner.run("base-schema.schema-version", () =>
              database
                .prepare(
                  "INSERT OR REPLACE INTO schema_meta(key, value) VALUES('schema_version', ?)",
                )
                .run(String(LOCAL_SCHEMA_VERSION)),
            );
            applyExtensionMigrations(database, existingExtensionVersion, migrationRunner);
            verifySchema(database);
            reconcileLocalMessageExtensions(database, migrationRunner, {
              force: messageExtensionTriggerCount !== 2,
            });
            reconcileLocalAuditAttributions(database, migrationRunner);
          })
          .immediate();
        guarded.verify();
        openedDatabase = guarded;
      } catch (error: unknown) {
        database.close();
        throw error;
      }
    },
    30_000,
  );
  const initializedDatabase = openedDatabase as ReturnType<
    typeof openPrivateSqliteDatabase
  > | null;
  if (initializedDatabase === null) {
    throw new CommonsError("Commons local database initialization did not complete", {
      code: "local_database_initialization_failed",
    });
  }
  const database = initializedDatabase.database;

  const now = options.now ?? (() => new Date());
  const nowSeconds = options.nowSeconds;
  const makeId = options.makeId ?? ((prefix: CommonsIdPrefix) => makeCommonsId(prefix));
  function resourceClock(): {timestamp: string; seconds: number} {
    const date = now();
    const seconds = nowSeconds === undefined ? date.getTime() / 1_000 : nowSeconds();
    if (!Number.isFinite(seconds)) {
      throw new CommonsError("clock returned an invalid timestamp", {code: "invalid_clock"});
    }
    return {timestamp: utcTimestamp(() => date), seconds};
  }

  let closed = false;
  const registerAgent = database.transaction((input: PersistAgentRegistration) => {
    const agent = input.agent;
    database
      .prepare(
        `INSERT INTO agents(
          agent_id, name, runtime, runtime_version, host, pid, workspace, repo, branch, task_id,
          capabilities, status, registered_at, heartbeat_at, stale_after_seconds
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.agent_id,
        agent.name,
        agent.runtime,
        agent.runtime_version,
        agent.host,
        agent.pid,
        agent.workspace,
        agent.repo,
        agent.branch,
        agent.task_id,
        agent.capabilities,
        agent.status,
        agent.registered_at,
        agent.heartbeat_at,
        agent.stale_after_seconds,
      );
    if (input.task) {
      const task = input.task;
      database
        .prepare(
          `INSERT INTO tasks(
            task_id, title, status, owner_agent_id, summary, created_at, updated_at
          ) VALUES(?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.task_id,
          task.title,
          task.status,
          task.owner_agent_id,
          task.summary,
          task.created_at,
          task.updated_at,
        );
    }
    const audit = appendAuditEvent(
      database,
      "agent.registered",
      {agent_id: agent.agent_id, runtime: agent.runtime, workspace: agent.workspace},
      input.audit_created_at,
      agent.agent_id,
      input.task?.task_id ?? null,
    );
    return {
      agent: database.prepare("SELECT * FROM agents WHERE agent_id = ?").get(agent.agent_id) as LocalAgentRecord,
      audit,
      ...(input.task === undefined ? {} : {task: input.task}),
    };
  });
  const heartbeatAgent = database.transaction(
    (agentId: string, status: string | undefined, heartbeatAt: string, auditCreatedAt: string) => {
      const exists = database.prepare("SELECT 1 FROM agents WHERE agent_id = ?").pluck().get(agentId);
      if (!exists) throw new CommonsError(`unknown agent: ${agentId}`);
      database
        .prepare(
          "UPDATE agents SET heartbeat_at = ?, status = COALESCE(?, status) WHERE agent_id = ?",
        )
        .run(heartbeatAt, status ?? null, agentId);
      const audit = appendAuditEvent(
        database,
        "agent.heartbeat",
        {agent_id: agentId, status: status ?? null},
        auditCreatedAt,
        agentId,
      );
      return {
        agent: database.prepare("SELECT * FROM agents WHERE agent_id = ?").get(agentId) as LocalAgentRecord,
        audit,
      };
    },
  );
  const unregisterAgent = database.transaction(
    (agentId: string, heartbeatAt: string, auditCreatedAt: string) => {
      const exists = database.prepare("SELECT 1 FROM agents WHERE agent_id = ?").pluck().get(agentId);
      if (!exists) throw new CommonsError(`unknown agent: ${agentId}`);
      database
        .prepare("UPDATE agents SET status = 'offline', heartbeat_at = ? WHERE agent_id = ?")
        .run(heartbeatAt, agentId);
      const audit = appendAuditEvent(
        database,
        "agent.unregistered",
        {agent_id: agentId},
        auditCreatedAt,
        agentId,
      );
      return {
        agent: database.prepare("SELECT * FROM agents WHERE agent_id = ?").get(agentId) as LocalAgentRecord,
        audit,
      };
    },
  );
  const appendAudit = (
    eventType: string,
    payload: Record<string, unknown>,
    createdAt: string,
    actorAgentId: string | null,
    taskId: string | null = null,
    resourceId: string | null = null,
  ): LocalAuditEvent =>
    appendAuditEvent(
      database,
      eventType,
      payload,
      createdAt,
      actorAgentId,
      taskId,
      resourceId,
    );
  const resourceOperations = createLocalResourceOperations({
    database,
    clock: resourceClock,
    makeId,
    appendAudit,
  });
  const operationOperations = createLocalOperationOperations({
    database,
    now: () => resourceClock().timestamp,
    makeId,
    appendAudit,
  });
  const artifactOperations = createLocalArtifactOperations({
    database,
    paths: options.paths,
    now: () => resourceClock().timestamp,
    makeId,
    appendAudit,
  });
  const auditOperations = createLocalAuditOperations(database);
  const outboxOperations = createLocalOutboxOperations(database);
  const taskOperations = createLocalTaskOperations({
    database,
    now: () => resourceClock().timestamp,
    makeId,
    appendAudit,
  });
  const planOperations = createLocalPlanOperations({
    database,
    now: () => resourceClock().timestamp,
    makeId,
    appendAudit,
  });
  const messageOperations = createLocalMessageOperations({
    database,
    now: () => resourceClock().timestamp,
    makeId,
    appendAudit,
  });
  return {
    ...artifactOperations,
    ...auditOperations,
    ...messageOperations,
    ...operationOperations,
    ...outboxOperations,
    ...planOperations,
    ...resourceOperations,
    ...taskOperations,
    path: options.paths.localDatabase,
    schemaVersion: () => readSchemaVersion(database) ?? LOCAL_SCHEMA_VERSION,
    extensionSchemaVersion: () =>
      readExtensionSchemaVersion(database) ?? LOCAL_EXTENSION_SCHEMA_VERSION,
    journalMode: () => String(database.pragma("journal_mode", {simple: true})),
    foreignKeysEnabled: () => Number(database.pragma("foreign_keys", {simple: true})) === 1,
    busyTimeoutMilliseconds: () => Number(database.pragma("busy_timeout", {simple: true})),
    integrityCheck: () => String(database.pragma("integrity_check", {simple: true})),
    backup: async (destination) => {
      await replaceSqliteBackupAtomically({
        source: options.paths.localDatabase,
        destination,
        copyTo: (path) => database.backup(path),
        ...(options.backupFaultInjector
          ? {faultInjector: options.backupFaultInjector}
          : {}),
      });
    },
    registerAgent: (input) => registerAgent.immediate(input),
    heartbeatAgent: (agentId, status, heartbeatAt, auditCreatedAt) =>
      heartbeatAgent.immediate(agentId, status, heartbeatAt, auditCreatedAt),
    unregisterAgent: (agentId, heartbeatAt, auditCreatedAt) =>
      unregisterAgent.immediate(agentId, heartbeatAt, auditCreatedAt),
    listAgents: () =>
      database.prepare("SELECT * FROM agents ORDER BY registered_at").all() as LocalAgentRecord[],
    findAgent: (agentId) =>
      (database.prepare("SELECT * FROM agents WHERE agent_id = ?").get(agentId) as
        | LocalAgentRecord
        | undefined) ?? null,
    currentStatus: (version) => {
      resourceOperations.listLeases(false);
      return {
        version,
        agents: database
          .prepare("SELECT * FROM agents ORDER BY heartbeat_at DESC")
          .all() as LocalAgentRecord[],
        tasks: database
          .prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 10")
          .all() as Array<Record<string, unknown>>,
        active_leases: database
          .prepare("SELECT * FROM leases WHERE state = 'active' ORDER BY acquired_at DESC")
          .all() as Array<Record<string, unknown>>,
        unread_messages: (
          database
            .prepare("SELECT * FROM messages WHERE acked_at IS NULL ORDER BY created_at DESC LIMIT 10")
            .all() as Array<Record<string, unknown>>
        ).map((message) => ({...message, untrusted: true})),
        recent_events: database
          .prepare("SELECT * FROM audit_events ORDER BY event_id DESC LIMIT 10")
          .all() as Array<Record<string, unknown>>,
      };
    },
    close: () => {
      if (closed) return;
      closed = true;
      database.close();
    },
  };
}
