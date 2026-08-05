import Database from "better-sqlite3";
import {chmodSync, mkdirSync} from "node:fs";
import {dirname} from "node:path";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson, hashAuditEvent} from "../core/index.js";
import {LOCAL_SCHEMA, LOCAL_SCHEMA_COLUMNS, LOCAL_SCHEMA_VERSION} from "./local-schema.js";

export interface OpenLocalStoreOptions {
  paths: CommonsPaths;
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

export interface LocalStore {
  readonly path: string;
  schemaVersion(): number;
  journalMode(): string;
  foreignKeysEnabled(): boolean;
  busyTimeoutMilliseconds(): number;
  integrityCheck(): string;
  backup(destination: string): Promise<void>;
  registerAgent(input: PersistAgentRegistration): void;
  heartbeatAgent(agentId: string, status: string | undefined, heartbeatAt: string, auditCreatedAt: string): void;
  unregisterAgent(agentId: string, heartbeatAt: string, auditCreatedAt: string): void;
  listAgents(): LocalAgentRecord[];
  findAgent(agentId: string): LocalAgentRecord | null;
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

function setPrivateFileMode(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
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

function verifySchema(database: Database.Database): void {
  for (const [table, expectedColumns] of Object.entries(LOCAL_SCHEMA_COLUMNS)) {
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

function appendAuditEvent(
  database: Database.Database,
  eventType: string,
  payload: Record<string, unknown>,
  createdAt: string,
  actorAgentId: string | null,
  taskId: string | null = null,
  resourceId: string | null = null,
): void {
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
}

export function openLocalStore(options: OpenLocalStoreOptions): LocalStore {
  ensureBaseDirectories(options.paths);
  const database = new Database(options.paths.localDatabase, {timeout: 30_000});
  try {
    const existingVersion = readSchemaVersion(database);
    if (existingVersion !== null && existingVersion > LOCAL_SCHEMA_VERSION) {
      throw new CommonsError(
        `Commons database schema ${existingVersion} is newer than supported schema ${LOCAL_SCHEMA_VERSION}`,
        {
          code: "unsupported_schema_version",
          details: {database: options.paths.localDatabase, supported: LOCAL_SCHEMA_VERSION, actual: existingVersion},
          remediation: "Upgrade agent-commons before opening this database.",
        },
      );
    }
    database.pragma("foreign_keys = ON");
    database.pragma("journal_mode = WAL");
    database.pragma("busy_timeout = 5000");
    database
      .transaction(() => {
        database.exec(LOCAL_SCHEMA);
        database
          .prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES('schema_version', ?)")
          .run(String(LOCAL_SCHEMA_VERSION));
        verifySchema(database);
      })
      .immediate();
    setPrivateFileMode(options.paths.localDatabase);
  } catch (error: unknown) {
    database.close();
    throw error;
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
    appendAuditEvent(
      database,
      "agent.registered",
      {agent_id: agent.agent_id, runtime: agent.runtime, workspace: agent.workspace},
      input.audit_created_at,
      agent.agent_id,
      input.task?.task_id ?? null,
    );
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
      appendAuditEvent(
        database,
        "agent.heartbeat",
        {agent_id: agentId, status: status ?? null},
        auditCreatedAt,
        agentId,
      );
    },
  );
  const unregisterAgent = database.transaction(
    (agentId: string, heartbeatAt: string, auditCreatedAt: string) => {
      const exists = database.prepare("SELECT 1 FROM agents WHERE agent_id = ?").pluck().get(agentId);
      if (!exists) throw new CommonsError(`unknown agent: ${agentId}`);
      database
        .prepare("UPDATE agents SET status = 'offline', heartbeat_at = ? WHERE agent_id = ?")
        .run(heartbeatAt, agentId);
      appendAuditEvent(
        database,
        "agent.unregistered",
        {agent_id: agentId},
        auditCreatedAt,
        agentId,
      );
    },
  );
  return {
    path: options.paths.localDatabase,
    schemaVersion: () => readSchemaVersion(database) ?? LOCAL_SCHEMA_VERSION,
    journalMode: () => String(database.pragma("journal_mode", {simple: true})),
    foreignKeysEnabled: () => Number(database.pragma("foreign_keys", {simple: true})) === 1,
    busyTimeoutMilliseconds: () => Number(database.pragma("busy_timeout", {simple: true})),
    integrityCheck: () => String(database.pragma("integrity_check", {simple: true})),
    backup: async (destination) => {
      mkdirSync(dirname(destination), {mode: 0o700, recursive: true});
      await database.backup(destination);
      setPrivateFileMode(destination);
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
    close: () => {
      if (closed) return;
      closed = true;
      database.close();
    },
  };
}
