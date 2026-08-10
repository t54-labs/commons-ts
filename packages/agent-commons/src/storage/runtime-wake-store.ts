import Database from "better-sqlite3";
import {randomUUID} from "node:crypto";
import {isAbsolute, resolve} from "node:path";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import type {DateFactory} from "../core/index.js";
import {utcTimestamp} from "../core/index.js";
import {inspectProcess} from "../process/process-identity.js";
import {openPrivateSqliteDatabase} from "../process/private-sqlite.js";
import {
  RUNTIME_WAKE_CAPABILITIES,
  RUNTIME_WAKE_MODES,
  RUNTIME_WAKE_RUNTIMES,
  type RuntimeWakeMode,
  type RuntimeWakeRuntime,
} from "../runtime-adapters/wake.js";
import {
  createMigrationStatementRunner,
  sqliteSchemaObjectsPresent,
} from "./migration-runner.js";
import type {MigrationFaultInjector} from "./migration-runner.js";

export const RUNTIME_WAKE_SCHEMA_VERSION = 3;

const RUNTIME_WAKE_SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_wake_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_wake_targets (
  remote_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  mode TEXT NOT NULL,
  executable TEXT,
  workspace TEXT NOT NULL,
  session_id TEXT,
  timeout_seconds INTEGER NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  generation INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(remote_name, project_id, subscriber_id)
);

CREATE TABLE IF NOT EXISTS runtime_wake_tombstones (
  remote_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  removed_at TEXT NOT NULL,
  PRIMARY KEY(remote_name, project_id, subscriber_id)
);

CREATE TABLE IF NOT EXISTS runtime_wake_activations (
  remote_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  PRIMARY KEY(remote_name, project_id, subscriber_id)
);

CREATE TABLE IF NOT EXISTS runtime_wake_notifications (
  remote_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  first_event_id INTEGER NOT NULL,
  last_event_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending', 'claimed', 'delivered', 'failed', 'cleared')),
  attempt_count INTEGER NOT NULL,
  claim_id TEXT,
  claim_expires_at REAL,
  claim_target_generation INTEGER,
  claim_owner_pid INTEGER,
  claim_owner_token TEXT,
  claim_child_pid INTEGER,
  claim_child_token TEXT,
  cancel_requested INTEGER NOT NULL CHECK(cancel_requested IN (0, 1)),
  not_before_at REAL NOT NULL,
  last_error_code TEXT,
  observed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  executed_at TEXT,
  delivered_at TEXT,
  PRIMARY KEY(remote_name, project_id, subscriber_id, agent_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_runtime_wake_notifications_pending
  ON runtime_wake_notifications(
    remote_name, project_id, subscriber_id, agent_id, state, not_before_at,
    first_event_id, message_id
  );

CREATE TABLE IF NOT EXISTS runtime_wake_reconciliations (
  remote_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  window_complete INTEGER NOT NULL CHECK(window_complete IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(remote_name, project_id, subscriber_id)
);

CREATE TABLE IF NOT EXISTS runtime_wake_session_locks (
  runtime TEXT NOT NULL,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active', 'released')),
  lock_id TEXT,
  fencing_epoch INTEGER NOT NULL,
  owner_pid INTEGER,
  owner_token TEXT,
  child_pid INTEGER,
  child_token TEXT,
  acquired_at TEXT,
  heartbeat_at TEXT,
  expires_at REAL,
  released_at TEXT,
  PRIMARY KEY(runtime, session_id)
);
`;

const RUNTIME_WAKE_SCHEMA_OBJECTS = [
  {type: "table", name: "runtime_wake_meta"},
  {type: "table", name: "runtime_wake_targets"},
  {type: "table", name: "runtime_wake_tombstones"},
  {type: "table", name: "runtime_wake_activations"},
  {type: "table", name: "runtime_wake_notifications"},
  {type: "index", name: "idx_runtime_wake_notifications_pending"},
  {type: "table", name: "runtime_wake_reconciliations"},
  {type: "table", name: "runtime_wake_session_locks"},
] as const;

function currentRuntimeWakeSchemaVersion(database: Database.Database): number | null {
  if (!sqliteSchemaObjectsPresent(database, RUNTIME_WAKE_SCHEMA_OBJECTS)) return null;
  const value = database
    .prepare("SELECT value FROM runtime_wake_meta WHERE key = 'schema_version'")
    .pluck()
    .get();
  if (value === undefined) return null;
  const version = Number(value);
  if (version === RUNTIME_WAKE_SCHEMA_VERSION) {
    const columns = database
      .prepare("PRAGMA table_info(runtime_wake_notifications)")
      .all() as Array<{name: string}>;
    if (!columns.some((column) => column.name === "executed_at")) return null;
  }
  return version;
}

const sqliteRetrySignal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function isSqliteBusy(error: unknown): boolean {
  return error !== null
    && typeof error === "object"
    && "code" in error
    && (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED");
}

function enableWalWithRetry(database: Database.Database, timeoutMs = 5_000): void {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      database.pragma("journal_mode = WAL");
      return;
    } catch (error: unknown) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(sqliteRetrySignal, 0, 0, 10);
    }
  }
}

const defaultTimeoutSeconds = 300;
const minimumTimeoutSeconds = 10;
const maximumTimeoutSeconds = 1_800;
const defaultClaimTtlSeconds = 60;
const targetChangeGraceSeconds = 10;
const defaultSessionLockTtlSeconds = 360;
const minimumSessionLockTtlSeconds = 30;
const maximumSessionLockTtlSeconds = 3_600;

export interface RuntimeWakeScope {
  remote: string;
  project: string;
  subscriber: string;
}

export interface RuntimeWakeTarget extends RuntimeWakeScope {
  agent_id: string;
  runtime: RuntimeWakeRuntime;
  mode: RuntimeWakeMode;
  executable: string | null;
  workspace: string;
  session_id: string | null;
  timeout_seconds: number;
  enabled: boolean;
  generation: number;
  updated_at: string;
}

export interface RuntimeWakeActivation extends RuntimeWakeScope {
  agent_id: string;
  started_at: string;
}

export interface UpsertRuntimeWakeTarget extends RuntimeWakeScope {
  agent_id: string;
  runtime: RuntimeWakeRuntime;
  mode?: RuntimeWakeMode;
  executable?: string | null;
  workspace: string;
  session_id?: string | null;
  timeout_seconds?: number;
  enabled?: boolean;
}

export type RuntimeWakeNotificationState =
  | "pending"
  | "claimed"
  | "delivered"
  | "failed"
  | "cleared";

export interface RuntimeWakeNotification extends RuntimeWakeScope {
  agent_id: string;
  message_id: string;
  first_event_id: number;
  last_event_id: number;
  state: RuntimeWakeNotificationState;
  attempt_count: number;
  claim_id: string | null;
  claim_expires_at: number | null;
  claim_target_generation: number | null;
  claim_owner_pid: number | null;
  claim_child_pid: number | null;
  cancel_requested: boolean;
  not_before_at: number;
  last_error_code: string | null;
  observed_at: string;
  updated_at: string;
  executed_at: string | null;
  delivered_at: string | null;
}

export interface RuntimeWakeReconciliationResult {
  inserted: number;
  reactivated: number;
  cleared: number;
  pending: number;
  window_complete: boolean;
  event_id: number;
  ignored_stale: boolean;
}

export interface RuntimeWakeClaim extends RuntimeWakeScope {
  claim_id: string;
  claim_expires_at: number;
  target_generation: number;
  notifications: RuntimeWakeNotification[];
}

export interface FailRuntimeWakeClaimInput extends RuntimeWakeScope {
  claim_id: string;
  target_generation: number;
  error_code: string;
  retry_after_seconds?: number;
  max_attempts?: number;
}

export interface RuntimeWakeSessionLock {
  runtime: RuntimeWakeRuntime;
  session_id: string;
  state: "active" | "released";
  lock_id: string | null;
  fencing_epoch: number;
  owner_pid: number | null;
  child_pid: number | null;
  acquired_at: string | null;
  heartbeat_at: string | null;
  expires_at: number | null;
  released_at: string | null;
}

export interface RuntimeWakeStore {
  readonly path: string;
  schemaVersion(): number;
  upsertTarget(target: UpsertRuntimeWakeTarget): RuntimeWakeTarget;
  beginActivation(scope: RuntimeWakeScope & {agent_id: string}): boolean;
  completeActivation(scope: RuntimeWakeScope & {agent_id: string}): boolean;
  restoreReconciliation(scope: RuntimeWakeScope & {agent_id: string}): boolean;
  removeTarget(scope: RuntimeWakeScope & {agent_id: string}): boolean;
  getAgentBinding(scope: RuntimeWakeScope): string | null;
  activationPending(scope: RuntimeWakeScope): boolean;
  getActivation(scope: RuntimeWakeScope): RuntimeWakeActivation | null;
  listActivations(): RuntimeWakeActivation[];
  getTarget(scope: RuntimeWakeScope): RuntimeWakeTarget | null;
  listTargets(enabledOnly?: boolean): RuntimeWakeTarget[];
  reconcileUnreadMessages(input: RuntimeWakeScope & {
    agent_id: string;
    event_id: number;
    message_ids: readonly string[];
    window_complete: boolean;
  }): RuntimeWakeReconciliationResult;
  listNotifications(
    scope: RuntimeWakeScope,
    states?: readonly RuntimeWakeNotificationState[],
  ): RuntimeWakeNotification[];
  claimPending(input: RuntimeWakeScope & {
    limit?: number;
    claim_ttl_seconds?: number;
    max_attempts?: number;
  }): RuntimeWakeClaim | null;
  renewClaim(input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
    claim_ttl_seconds?: number;
  }): RuntimeWakeClaim;
  attachClaimProcess(input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
    child_pid: number;
  }): RuntimeWakeClaim;
  recordClaimExecuted(
    scope: RuntimeWakeScope,
    claimId: string,
    targetGeneration: number,
  ): number;
  completeExecutedClaim(
    scope: RuntimeWakeScope,
    claimId: string,
    targetGeneration: number,
  ): number;
  completeClaim(scope: RuntimeWakeScope, claimId: string, targetGeneration: number): number;
  completeClaims(claims: readonly RuntimeWakeClaim[]): number;
  failClaim(input: FailRuntimeWakeClaimInput): {pending: number; failed: number};
  failClaims(inputs: readonly FailRuntimeWakeClaimInput[]): {pending: number; failed: number};
  acquireSessionLock(input: {
    runtime: RuntimeWakeRuntime;
    session_id: string;
    ttl_seconds?: number;
  }): RuntimeWakeSessionLock;
  attachSessionProcess(input: {
    runtime: RuntimeWakeRuntime;
    session_id: string;
    lock_id: string;
    fencing_epoch: number;
    child_pid: number;
  }): RuntimeWakeSessionLock;
  renewSessionLock(input: {
    runtime: RuntimeWakeRuntime;
    session_id: string;
    lock_id: string;
    fencing_epoch: number;
    ttl_seconds?: number;
  }): RuntimeWakeSessionLock;
  releaseSessionLock(input: {
    runtime: RuntimeWakeRuntime;
    session_id: string;
    lock_id: string;
    fencing_epoch: number;
  }): RuntimeWakeSessionLock;
  getSessionLock(runtime: RuntimeWakeRuntime, sessionId: string): RuntimeWakeSessionLock | null;
  close(): void;
}

export interface OpenRuntimeWakeStoreOptions {
  paths: CommonsPaths;
  busyTimeoutMs?: number;
  now?: DateFactory;
  processId?: number;
  makeClaimId?: () => string;
  makeLockId?: () => string;
  ownerProcessToken?: string;
  processIdentityToken?: (pid: number) => string | null;
  processExists?: (pid: number) => boolean | null;
  migrationFaultInjector?: MigrationFaultInjector;
}

interface TargetRow {
  remote_name: string;
  project_id: string;
  subscriber_id: string;
  agent_id: string;
  runtime: string;
  mode: string;
  executable: string | null;
  workspace: string;
  session_id: string | null;
  timeout_seconds: number;
  enabled: 0 | 1;
  generation: number;
  updated_at: string;
}

interface NotificationRow {
  remote_name: string;
  project_id: string;
  subscriber_id: string;
  agent_id: string;
  message_id: string;
  first_event_id: number;
  last_event_id: number;
  state: RuntimeWakeNotificationState;
  attempt_count: number;
  claim_id: string | null;
  claim_expires_at: number | null;
  claim_target_generation: number | null;
  claim_owner_pid: number | null;
  claim_owner_token: string | null;
  claim_child_pid: number | null;
  claim_child_token: string | null;
  cancel_requested: 0 | 1;
  not_before_at: number;
  last_error_code: string | null;
  observed_at: string;
  updated_at: string;
  executed_at: string | null;
  delivered_at: string | null;
}

interface SessionLockRow {
  runtime: string;
  session_id: string;
  state: "active" | "released";
  lock_id: string | null;
  fencing_epoch: number;
  owner_pid: number | null;
  owner_token: string | null;
  child_pid: number | null;
  child_token: string | null;
  acquired_at: string | null;
  heartbeat_at: string | null;
  expires_at: number | null;
  released_at: string | null;
}

interface ReconciliationRow {
  agent_id: string;
  event_id: number;
  window_complete: 0 | 1;
  updated_at: string;
}

interface TombstoneRow {
  agent_id: string;
  removed_at: string;
}

interface ActivationRow {
  remote_name: string;
  project_id: string;
  subscriber_id: string;
  agent_id: string;
  started_at: string;
}

function activationFromRow(row: ActivationRow): RuntimeWakeActivation {
  return {
    remote: row.remote_name,
    project: row.project_id,
    subscriber: row.subscriber_id,
    agent_id: row.agent_id,
    started_at: row.started_at,
  };
}

function requireScope(scope: RuntimeWakeScope): void {
  for (const [field, value] of [
    ["remote", scope.remote],
    ["project", scope.project],
    ["subscriber", scope.subscriber],
  ] as const) {
    cleanText(value, field);
  }
}

function requireAgentBinding(
  subscriber: string,
  actualAgentId: string,
  expectedAgentId: string | undefined,
): void {
  if (expectedAgentId === undefined || expectedAgentId === actualAgentId) return;
  throw new CommonsError("runtime wake subscriber cannot be rebound to another Agent", {
    code: "runtime_wake_subscriber_rebound",
    details: {
      subscriber,
      expected_agent_id: expectedAgentId,
      actual_agent_id: actualAgentId,
    },
    remediation: "Create a new subscriber id for the new Agent identity.",
  });
}

function cleanText(value: string, field: string): string {
  const candidate = value.trim();
  if (!candidate || candidate.length > 512 || candidate.includes("\0")) {
    throw new CommonsError(`runtime wake ${field} is invalid`, {
      code: "invalid_runtime_wake_state",
      details: {field},
    });
  }
  return candidate;
}

function absolutePath(value: string, field: string): string {
  const candidate = cleanText(value, field);
  if (!isAbsolute(candidate)) {
    throw new CommonsError(`runtime wake ${field} must be an absolute path`, {
      code: "invalid_runtime_wake_state",
      details: {field},
    });
  }
  return resolve(candidate);
}

function positiveInteger(value: number, field: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new CommonsError(`runtime wake ${field} is invalid`, {
      code: "invalid_runtime_wake_state",
      details: {field},
    });
  }
  return value;
}

function timeoutSeconds(value: number | undefined): number {
  const candidate = value ?? defaultTimeoutSeconds;
  if (
    !Number.isSafeInteger(candidate)
    || candidate < minimumTimeoutSeconds
    || candidate > maximumTimeoutSeconds
  ) {
    throw new CommonsError("runtime wake timeout is invalid", {
      code: "invalid_runtime_wake_state",
      details: {field: "timeout_seconds"},
    });
  }
  return candidate;
}

function sessionLockTtlSeconds(value: number | undefined): number {
  const candidate = value ?? defaultSessionLockTtlSeconds;
  if (
    !Number.isSafeInteger(candidate)
    || candidate < minimumSessionLockTtlSeconds
    || candidate > maximumSessionLockTtlSeconds
  ) {
    throw new CommonsError("runtime wake session lock ttl is invalid", {
      code: "invalid_runtime_wake_state",
      details: {field: "ttl_seconds"},
    });
  }
  return candidate;
}

function requireEventId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CommonsError("runtime wake event id is invalid", {
      code: "invalid_runtime_wake_state",
      details: {field: "event_id"},
    });
  }
  return value;
}

function runtimeValue(value: string): RuntimeWakeRuntime {
  if (!(RUNTIME_WAKE_RUNTIMES as readonly string[]).includes(value)) {
    throw new CommonsError("runtime wake runtime is unsupported", {
      code: "invalid_runtime_wake_state",
      details: {runtime: value},
    });
  }
  return value as RuntimeWakeRuntime;
}

function modeValue(value: string): RuntimeWakeMode {
  if (!(RUNTIME_WAKE_MODES as readonly string[]).includes(value)) {
    throw new CommonsError("runtime wake mode is unsupported", {
      code: "invalid_runtime_wake_state",
      details: {mode: value},
    });
  }
  return value as RuntimeWakeMode;
}

function validateTarget(
  input: UpsertRuntimeWakeTarget,
): Omit<RuntimeWakeTarget, "updated_at" | "generation"> {
  requireScope(input);
  const runtime = runtimeValue(input.runtime);
  const mode = modeValue(input.mode ?? "next_turn");
  const workspace = absolutePath(input.workspace, "workspace");
  const executable = input.executable === null || input.executable === undefined
    ? null
    : absolutePath(input.executable, "executable");
  const sessionId = input.session_id === null || input.session_id === undefined
    ? null
    : cleanText(input.session_id, "session_id");
  if (mode === "next_turn" && (executable !== null || sessionId !== null)) {
    throw new CommonsError("next-turn wake targets must not start a runtime process", {
      code: "invalid_runtime_wake_state",
    });
  }
  if (mode === "new_run" && (executable === null || sessionId !== null)) {
    throw new CommonsError("new-run wake targets require an executable and no session id", {
      code: "invalid_runtime_wake_state",
    });
  }
  if (
    mode === "session_resume"
    && (executable === null || sessionId === null || !RUNTIME_WAKE_CAPABILITIES[runtime].session_resume)
  ) {
    throw new CommonsError(`${runtime} cannot use this session-resume wake target`, {
      code: "runtime_wake_mode_unsupported",
      details: {runtime, mode},
    });
  }
  return {
    remote: cleanText(input.remote, "remote"),
    project: cleanText(input.project, "project"),
    subscriber: cleanText(input.subscriber, "subscriber"),
    agent_id: cleanText(input.agent_id, "agent_id"),
    runtime,
    mode,
    executable,
    workspace,
    session_id: sessionId,
    timeout_seconds: timeoutSeconds(input.timeout_seconds),
    enabled: input.enabled ?? true,
  };
}

function targetFromRow(row: TargetRow): RuntimeWakeTarget {
  return {
    remote: row.remote_name,
    project: row.project_id,
    subscriber: row.subscriber_id,
    agent_id: row.agent_id,
    runtime: runtimeValue(row.runtime),
    mode: modeValue(row.mode),
    executable: row.executable,
    workspace: row.workspace,
    session_id: row.session_id,
    timeout_seconds: row.timeout_seconds,
    enabled: row.enabled === 1,
    generation: row.generation,
    updated_at: row.updated_at,
  };
}

function notificationFromRow(row: NotificationRow): RuntimeWakeNotification {
  return {
    remote: row.remote_name,
    project: row.project_id,
    subscriber: row.subscriber_id,
    agent_id: row.agent_id,
    message_id: row.message_id,
    first_event_id: row.first_event_id,
    last_event_id: row.last_event_id,
    state: row.state,
    attempt_count: row.attempt_count,
    claim_id: row.claim_id,
    claim_expires_at: row.claim_expires_at,
    claim_target_generation: row.claim_target_generation,
    claim_owner_pid: row.claim_owner_pid,
    claim_child_pid: row.claim_child_pid,
    cancel_requested: row.cancel_requested === 1,
    not_before_at: row.not_before_at,
    last_error_code: row.last_error_code,
    observed_at: row.observed_at,
    updated_at: row.updated_at,
    executed_at: row.executed_at,
    delivered_at: row.delivered_at,
  };
}

function sessionLockFromRow(row: SessionLockRow): RuntimeWakeSessionLock {
  return {
    runtime: runtimeValue(row.runtime),
    session_id: row.session_id,
    state: row.state,
    lock_id: row.lock_id,
    fencing_epoch: row.fencing_epoch,
    owner_pid: row.owner_pid,
    child_pid: row.child_pid,
    acquired_at: row.acquired_at,
    heartbeat_at: row.heartbeat_at,
    expires_at: row.expires_at,
    released_at: row.released_at,
  };
}

function errorCode(value: string): string {
  const candidate = value.trim().toLowerCase();
  return /^[a-z][a-z0-9_]{0,63}$/u.test(candidate) ? candidate : "runtime_wake_failed";
}

function defaultProcessIdentityToken(pid: number): string | null {
  return pid > 1 ? inspectProcess(pid).token : null;
}

function defaultProcessExists(pid: number): boolean | null {
  return pid > 1 ? inspectProcess(pid).alive : false;
}

export function openRuntimeWakeStore(options: OpenRuntimeWakeStoreOptions): RuntimeWakeStore {
  ensureBaseDirectories(options.paths);
  const path = options.paths.runtimeWakeDatabase;
  const guarded = openPrivateSqliteDatabase(
    path,
    {timeout: 30_000},
    "Commons runtime wake database",
  );
  const database = guarded.database;
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 30_000) {
    database.close();
    throw new CommonsError("runtime wake busy timeout is invalid", {
      code: "invalid_runtime_wake_state",
      details: {field: "busy_timeout_ms"},
    });
  }
  const now = options.now ?? (() => new Date());
  const processId = positiveInteger(options.processId ?? process.pid, "owner_pid");
  const makeClaimId = options.makeClaimId ?? (() => `wake_${randomUUID().replaceAll("-", "")}`);
  const makeLockId = options.makeLockId ?? (() => `lock_${randomUUID().replaceAll("-", "")}`);
  const processIdentityToken = options.processIdentityToken ?? defaultProcessIdentityToken;
  const processExists = options.processExists ?? defaultProcessExists;
  const ownerProcessToken = cleanText(
    options.ownerProcessToken ?? processIdentityToken(processId) ?? "",
    "owner_process_token",
  );
  const processIdentityBlocksReclaim = (pid: number | null, token: string | null): boolean => {
    if (pid === null || token === null) return false;
    const observed = processIdentityToken(pid);
    if (observed !== null) return observed === token;
    return processExists(pid) !== false;
  };
  const processIdentityKey = (pid: number, token: string): string => `${String(pid)}\0${token}`;
  const protectDatabaseFiles = (): void => guarded.verify();
  try {
    database.pragma(`busy_timeout = ${String(busyTimeoutMs)}`);
    const currentVersion = currentRuntimeWakeSchemaVersion(database);
    const journalMode = String(database.pragma("journal_mode", {simple: true})).toLowerCase();
    if (journalMode !== "wal") enableWalWithRetry(database, busyTimeoutMs);
    if (currentVersion !== RUNTIME_WAKE_SCHEMA_VERSION) {
      const migration = createMigrationStatementRunner({
        database,
        store: "runtime-wake",
        faultInjector: options.migrationFaultInjector,
      });
      database.transaction(() => {
        migration.execScript("base-schema", RUNTIME_WAKE_SCHEMA);
        migration.run("schema-version.initialize", () =>
          database
            .prepare(
              `INSERT INTO runtime_wake_meta(key, value) VALUES('schema_version', ?)
               ON CONFLICT(key) DO NOTHING`,
            )
            .run(String(RUNTIME_WAKE_SCHEMA_VERSION)),
        );
        const version = database
          .prepare("SELECT value FROM runtime_wake_meta WHERE key = 'schema_version'")
          .pluck()
          .get();
        const actualVersion = Number(version);
        if (![1, 2, RUNTIME_WAKE_SCHEMA_VERSION].includes(actualVersion)) {
          throw new CommonsError(`unsupported runtime wake schema version: ${String(version)}`, {
            code: "unsupported_schema_version",
            details: {path, expected: RUNTIME_WAKE_SCHEMA_VERSION, actual: version},
          });
        }
        const notificationColumns = database
          .prepare("PRAGMA table_info(runtime_wake_notifications)")
          .all() as Array<{name: string}>;
        if (!notificationColumns.some((column) => column.name === "executed_at")) {
          migration.run("execution-receipt.add", () =>
            database
              .prepare("ALTER TABLE runtime_wake_notifications ADD COLUMN executed_at TEXT")
              .run(),
          );
        }
        if (actualVersion < RUNTIME_WAKE_SCHEMA_VERSION) {
          migration.run("schema-version.update", () =>
            database
              .prepare("UPDATE runtime_wake_meta SET value = ? WHERE key = 'schema_version'")
              .run(String(RUNTIME_WAKE_SCHEMA_VERSION)),
          );
        }
      }).immediate();
      protectDatabaseFiles();
    }
  } catch (error: unknown) {
    database.close();
    throw error;
  }

  const findTarget = database.prepare(
    `SELECT * FROM runtime_wake_targets
     WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
  );
  const findTombstone = database.prepare(
    `SELECT agent_id, removed_at FROM runtime_wake_tombstones
     WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
  );
  const findActivation = database.prepare(
    `SELECT remote_name, project_id, subscriber_id, agent_id, started_at
     FROM runtime_wake_activations
     WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
  );
  const findSessionLock = database.prepare(
    "SELECT * FROM runtime_wake_session_locks WHERE runtime = ? AND session_id = ?",
  );

  const reconcileTransaction = database.transaction((input: RuntimeWakeScope & {
    agent_id: string;
    event_id: number;
    message_ids: readonly string[];
    window_complete: boolean;
  }): RuntimeWakeReconciliationResult => {
    requireScope(input);
    const agentId = cleanText(input.agent_id, "agent_id");
    const eventId = requireEventId(input.event_id);
    const seconds = now().getTime() / 1_000;
    const timestamp = utcTimestamp(now);
    const messageIds = [...new Set(input.message_ids.map((value) => cleanText(value, "message_id")))];
    const previous = database
      .prepare(
        `SELECT agent_id, event_id, window_complete, updated_at
         FROM runtime_wake_reconciliations
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
      )
      .get(input.remote, input.project, input.subscriber) as ReconciliationRow | undefined;
    const target = findTarget.get(
      input.remote,
      input.project,
      input.subscriber,
    ) as TargetRow | undefined;
    const tombstone = findTombstone.get(
      input.remote,
      input.project,
      input.subscriber,
    ) as TombstoneRow | undefined;
    const activation = findActivation.get(
      input.remote,
      input.project,
      input.subscriber,
    ) as ActivationRow | undefined;
    requireAgentBinding(input.subscriber, agentId, target?.agent_id);
    requireAgentBinding(input.subscriber, agentId, previous?.agent_id);
    requireAgentBinding(input.subscriber, agentId, tombstone?.agent_id);
    requireAgentBinding(input.subscriber, agentId, activation?.agent_id);
    const pendingCount = (): number => Number(database
      .prepare(
        `SELECT COUNT(*) FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?
           AND state IN ('pending', 'claimed')`,
      )
      .pluck()
      .get(input.remote, input.project, input.subscriber, agentId));
    const saveReconciliation = (): void => {
      database
        .prepare(
          `INSERT INTO runtime_wake_reconciliations(
             remote_name, project_id, subscriber_id, agent_id, event_id, window_complete, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(remote_name, project_id, subscriber_id) DO UPDATE SET
             agent_id = excluded.agent_id, event_id = excluded.event_id,
             window_complete = excluded.window_complete, updated_at = excluded.updated_at`,
        )
        .run(
          input.remote,
          input.project,
          input.subscriber,
          agentId,
          eventId,
          input.window_complete ? 1 : 0,
          timestamp,
        );
    };
    if (previous && eventId < previous.event_id) {
      return {
        inserted: 0,
        reactivated: 0,
        cleared: 0,
        pending: pendingCount(),
        window_complete: previous.window_complete === 1,
        event_id: previous.event_id,
        ignored_stale: true,
      };
    }
    if (tombstone !== undefined) {
      saveReconciliation();
      return {
        inserted: 0,
        reactivated: 0,
        cleared: 0,
        pending: pendingCount(),
        window_complete: input.window_complete,
        event_id: eventId,
        ignored_stale: false,
      };
    }
    const existingQuery = database.prepare(
      `SELECT * FROM runtime_wake_notifications
       WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
         AND agent_id = ? AND message_id = ?`,
    );
    const insert = database.prepare(
      `INSERT INTO runtime_wake_notifications(
         remote_name, project_id, subscriber_id, agent_id, message_id,
         first_event_id, last_event_id, state, attempt_count, claim_id, claim_expires_at,
         claim_target_generation, claim_owner_pid, claim_owner_token, claim_child_pid,
         claim_child_token, cancel_requested, not_before_at, last_error_code,
         observed_at, updated_at, executed_at, delivered_at
       ) VALUES(
         ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0,
         ?, NULL, ?, ?, NULL, NULL
       )`,
    );
    const updatePending = database.prepare(
      `UPDATE runtime_wake_notifications
       SET last_event_id = MAX(last_event_id, ?), updated_at = ?
       WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
         AND agent_id = ? AND message_id = ?`,
    );
    const reactivate = database.prepare(
      `UPDATE runtime_wake_notifications
       SET first_event_id = ?, last_event_id = ?, state = 'pending', attempt_count = 0,
           claim_id = NULL, claim_expires_at = NULL, claim_target_generation = NULL,
           claim_owner_pid = NULL, claim_owner_token = NULL, claim_child_pid = NULL,
           claim_child_token = NULL, cancel_requested = 0, not_before_at = ?, last_error_code = NULL,
           observed_at = ?, updated_at = ?, executed_at = NULL, delivered_at = NULL
       WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
         AND agent_id = ? AND message_id = ? AND last_event_id <= ?`,
    );
    let inserted = 0;
    let reactivated = 0;
    for (const messageId of messageIds) {
      const existing = existingQuery.get(
        input.remote,
        input.project,
        input.subscriber,
        agentId,
        messageId,
      ) as NotificationRow | undefined;
      if (!existing) {
        insert.run(
          input.remote,
          input.project,
          input.subscriber,
          agentId,
          messageId,
          eventId,
          eventId,
          seconds,
          timestamp,
          timestamp,
        );
        inserted += 1;
      } else if (existing.state === "cleared") {
        reactivate.run(
          eventId,
          eventId,
          seconds,
          timestamp,
          timestamp,
          input.remote,
          input.project,
          input.subscriber,
          agentId,
          messageId,
          eventId,
        );
        reactivated += 1;
      } else {
        updatePending.run(
          eventId,
          timestamp,
          input.remote,
          input.project,
          input.subscriber,
          agentId,
          messageId,
        );
      }
    }
    let cleared = 0;
    if (input.window_complete) {
      const present = new Set(messageIds);
      const candidates = database
        .prepare(
          `SELECT message_id FROM runtime_wake_notifications
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?
             AND state IN ('pending', 'claimed') AND last_event_id <= ?`,
        )
        .pluck()
        .all(input.remote, input.project, input.subscriber, agentId, eventId) as string[];
      const clear = database.prepare(
        `UPDATE runtime_wake_notifications
         SET state = 'cleared', claim_id = NULL, claim_expires_at = NULL,
             claim_target_generation = NULL, claim_owner_pid = NULL, claim_owner_token = NULL,
             claim_child_pid = NULL, claim_child_token = NULL, cancel_requested = 0, updated_at = ?
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND agent_id = ? AND message_id = ? AND last_event_id <= ?`,
      );
      for (const messageId of candidates) {
        if (present.has(messageId)) continue;
        clear.run(
          timestamp,
          input.remote,
          input.project,
          input.subscriber,
          agentId,
          messageId,
          eventId,
        );
        cleared += 1;
      }
    }
    saveReconciliation();
    return {
      inserted,
      reactivated,
      cleared,
      pending: pendingCount(),
      window_complete: input.window_complete,
      event_id: eventId,
      ignored_stale: false,
    };
  });

  const claimTransaction = database.transaction((input: RuntimeWakeScope & {
    limit?: number;
    claim_ttl_seconds?: number;
    max_attempts?: number;
    observed_process_liveness: ReadonlyMap<string, boolean | null>;
  }): RuntimeWakeClaim | null => {
    requireScope(input);
    const targetRow = findTarget.get(input.remote, input.project, input.subscriber) as
      | TargetRow
      | undefined;
    const limit = positiveInteger(input.limit ?? 100, "limit", 1_000);
    const maxAttempts = positiveInteger(input.max_attempts ?? 5, "max_attempts", 100);
    const seconds = now().getTime() / 1_000;
    const timestamp = utcTimestamp(now);
    const claimedRows = database
      .prepare(
        `SELECT * FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed'
         ORDER BY claim_expires_at ASC, first_event_id ASC LIMIT 1000`,
      )
      .all(input.remote, input.project, input.subscriber) as NotificationRow[];
    const reclaim = database.prepare(
      `UPDATE runtime_wake_notifications
       SET state = ?,
           claim_id = NULL, claim_expires_at = NULL, claim_target_generation = NULL,
           claim_owner_pid = NULL, claim_owner_token = NULL, claim_child_pid = NULL,
           claim_child_token = NULL, cancel_requested = 0, not_before_at = ?,
           last_error_code = 'runtime_wake_claim_expired', updated_at = ?, executed_at = NULL
       WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?
         AND message_id = ? AND state = 'claimed' AND claim_id = ?`,
    );
    const settleExecuted = database.prepare(
      `UPDATE runtime_wake_notifications
       SET state = 'delivered', claim_id = NULL, claim_expires_at = NULL,
           claim_target_generation = NULL, claim_owner_pid = NULL, claim_owner_token = NULL,
           claim_child_pid = NULL, claim_child_token = NULL, cancel_requested = 0,
           last_error_code = NULL, updated_at = ?, delivered_at = ?
       WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?
         AND message_id = ? AND state = 'claimed' AND claim_id = ?
         AND claim_target_generation = ? AND claim_owner_pid = ? AND claim_owner_token = ?
         AND executed_at IS NOT NULL`,
    );
    for (const row of claimedRows) {
      const childIdentity = row.claim_child_pid !== null && row.claim_child_token !== null
        ? {pid: row.claim_child_pid, token: row.claim_child_token}
        : null;
      const childIdentityIncomplete =
        (row.claim_child_pid === null) !== (row.claim_child_token === null);
      const claimIdentityIncomplete = row.claim_id === null
        || row.claim_target_generation === null
        || row.claim_owner_pid === null
        || row.claim_owner_token === null;
      const childLive = childIdentity !== null
        ? input.observed_process_liveness.get(
          processIdentityKey(childIdentity.pid, childIdentity.token),
        )
        : false;
      const ownerIdentity = row.claim_owner_pid !== null && row.claim_owner_token !== null
        ? {pid: row.claim_owner_pid, token: row.claim_owner_token}
        : null;
      const ownerLive = ownerIdentity !== null
        ? input.observed_process_liveness.get(
          processIdentityKey(ownerIdentity.pid, ownerIdentity.token),
        )
        : null;
      const expired = (row.claim_expires_at ?? Number.POSITIVE_INFINITY) <= seconds;
      if (childIdentityIncomplete || (childIdentity !== null && childLive !== false)) continue;
      if (row.executed_at !== null) {
        if (claimIdentityIncomplete) continue;
        settleExecuted.run(
          timestamp,
          timestamp,
          input.remote,
          input.project,
          input.subscriber,
          row.agent_id,
          row.message_id,
          row.claim_id,
          row.claim_target_generation,
          row.claim_owner_pid,
          row.claim_owner_token,
        );
        continue;
      }
      if (!expired && ownerLive !== false) continue;
      reclaim.run(
        !targetRow || targetRow.enabled !== 1
          ? "cleared"
          : row.attempt_count >= maxAttempts ? "failed" : "pending",
        seconds,
        timestamp,
        input.remote,
        input.project,
        input.subscriber,
        row.agent_id,
        row.message_id,
        row.claim_id,
      );
    }
    const activation = findActivation.get(
      input.remote,
      input.project,
      input.subscriber,
    ) as ActivationRow | undefined;
    if (!targetRow || targetRow.enabled !== 1 || activation !== undefined) return null;
    const activeClaim = database
      .prepare(
        `SELECT 1 FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND state = 'claimed'
         LIMIT 1`,
      )
      .pluck()
      .get(input.remote, input.project, input.subscriber);
    if (activeClaim !== undefined) return null;
    const target = targetFromRow(targetRow);
    const claimTtl = positiveInteger(
      input.claim_ttl_seconds ?? (
        target.mode === "next_turn"
          ? defaultClaimTtlSeconds
          : Math.min(target.timeout_seconds + 30, maximumSessionLockTtlSeconds)
      ),
      "claim_ttl_seconds",
      maximumSessionLockTtlSeconds,
    );
    const rows = database
      .prepare(
        `SELECT * FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?
           AND state = 'pending' AND attempt_count < ? AND not_before_at <= ?
         ORDER BY first_event_id ASC, message_id ASC LIMIT ?`,
      )
      .all(
        input.remote,
        input.project,
        input.subscriber,
        target.agent_id,
        maxAttempts,
        seconds,
        limit,
      ) as NotificationRow[];
    if (rows.length === 0) return null;
    const claimId = cleanText(makeClaimId(), "claim_id");
    const claimExpiresAt = seconds + claimTtl;
    const claim = database.prepare(
      `UPDATE runtime_wake_notifications
       SET state = 'claimed', attempt_count = attempt_count + 1, claim_id = ?,
           claim_expires_at = ?, claim_target_generation = ?, claim_owner_pid = ?,
           claim_owner_token = ?, claim_child_pid = NULL, claim_child_token = NULL,
           cancel_requested = 0, updated_at = ?, executed_at = NULL
       WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?
         AND message_id = ? AND state = 'pending'`,
    );
    for (const row of rows) {
      const result = claim.run(
        claimId,
        claimExpiresAt,
        target.generation,
        processId,
        ownerProcessToken,
        timestamp,
        input.remote,
        input.project,
        input.subscriber,
        target.agent_id,
        row.message_id,
      );
      if (result.changes !== 1) {
        throw new CommonsError("runtime wake notification claim was lost", {
          code: "runtime_wake_claim_lost",
        });
      }
    }
    const notifications = database
      .prepare(
        `SELECT * FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND claim_id = ?
           AND claim_target_generation = ?
         ORDER BY first_event_id ASC, message_id ASC`,
      )
      .all(
        input.remote,
        input.project,
        input.subscriber,
        claimId,
        target.generation,
      ) as NotificationRow[];
    return {
      remote: input.remote,
      project: input.project,
      subscriber: input.subscriber,
      claim_id: claimId,
      claim_expires_at: claimExpiresAt,
      target_generation: target.generation,
      notifications: notifications.map(notificationFromRow),
    };
  });

  function claimPendingWithLiveness(input: RuntimeWakeScope & {
    limit?: number;
    claim_ttl_seconds?: number;
    max_attempts?: number;
  }): RuntimeWakeClaim | null {
    requireScope(input);
    const claimedProcesses = database
      .prepare(
        `SELECT claim_owner_pid AS owner_pid, claim_owner_token AS owner_token,
                claim_child_pid AS child_pid, claim_child_token AS child_token
         FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed'
         ORDER BY claim_expires_at ASC, first_event_id ASC LIMIT 1000`,
      )
      .all(
        input.remote,
        input.project,
        input.subscriber,
      ) as Array<{
        owner_pid: number | null;
        owner_token: string | null;
        child_pid: number | null;
        child_token: string | null;
      }>;
    const observedProcessLiveness = new Map<string, boolean | null>();
    for (const row of claimedProcesses) {
      for (const [pid, token] of [
        [row.owner_pid, row.owner_token],
        [row.child_pid, row.child_token],
      ] as const) {
        if (pid === null || token === null) continue;
        const key = processIdentityKey(pid, token);
        if (observedProcessLiveness.has(key)) continue;
        const observed = processIdentityToken(pid);
        observedProcessLiveness.set(
          key,
          observed === null
            ? processExists(pid) === false ? false : null
            : observed === token,
        );
      }
    }
    return claimTransaction.immediate({
      ...input,
      observed_process_liveness: observedProcessLiveness,
    });
  }

  const acquireSessionLockTransaction = database.transaction((input: {
    runtime: RuntimeWakeRuntime;
    session_id: string;
    ttl_seconds?: number;
  }): RuntimeWakeSessionLock => {
    const runtime = runtimeValue(input.runtime);
    const sessionId = cleanText(input.session_id, "session_id");
    const ttl = sessionLockTtlSeconds(input.ttl_seconds);
    const seconds = now().getTime() / 1_000;
    const timestamp = utcTimestamp(now);
    const existing = findSessionLock.get(runtime, sessionId) as SessionLockRow | undefined;
    if (existing?.state === "active") {
      const liveChild = processIdentityBlocksReclaim(existing.child_pid, existing.child_token);
      if (liveChild || (existing.expires_at ?? Number.POSITIVE_INFINITY) > seconds) {
        throw new CommonsError("runtime session already has an active wake owner", {
          code: "runtime_wake_session_busy",
          details: {runtime, session_id: sessionId, fencing_epoch: existing.fencing_epoch},
        });
      }
    }
    const lockId = cleanText(makeLockId(), "lock_id");
    const fencingEpoch = (existing?.fencing_epoch ?? 0) + 1;
    database
      .prepare(
        `INSERT INTO runtime_wake_session_locks(
           runtime, session_id, state, lock_id, fencing_epoch, owner_pid, owner_token,
           child_pid, child_token, acquired_at, heartbeat_at, expires_at, released_at
         ) VALUES(?, ?, 'active', ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL)
         ON CONFLICT(runtime, session_id) DO UPDATE SET
           state = 'active', lock_id = excluded.lock_id, fencing_epoch = excluded.fencing_epoch,
           owner_pid = excluded.owner_pid, owner_token = excluded.owner_token,
           child_pid = NULL, child_token = NULL, acquired_at = excluded.acquired_at,
           heartbeat_at = excluded.heartbeat_at, expires_at = excluded.expires_at,
           released_at = NULL`,
      )
      .run(
        runtime,
        sessionId,
        lockId,
        fencingEpoch,
        processId,
        ownerProcessToken,
        timestamp,
        timestamp,
        seconds + ttl,
      );
    return sessionLockFromRow(findSessionLock.get(runtime, sessionId) as SessionLockRow);
  });

  function failOwnedClaim(
    input: FailRuntimeWakeClaimInput,
  ): {pending: number; failed: number} {
    requireScope(input);
    const claimId = cleanText(input.claim_id, "claim_id");
    const targetGeneration = positiveInteger(input.target_generation, "target_generation");
    const maxAttempts = positiveInteger(input.max_attempts ?? 5, "max_attempts", 100);
    const retryAfter = input.retry_after_seconds ?? 1;
    if (!Number.isFinite(retryAfter) || retryAfter < 0 || retryAfter > 86_400) {
      throw new CommonsError("runtime wake retry delay is invalid", {
        code: "invalid_runtime_wake_state",
      });
    }
    const seconds = now().getTime() / 1_000;
    const timestamp = utcTimestamp(now);
    const target = findTarget.get(input.remote, input.project, input.subscriber) as
      | TargetRow
      | undefined;
    const rows = database
      .prepare(
        `SELECT * FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
           AND claim_owner_pid = ? AND claim_owner_token = ? AND executed_at IS NULL`,
      )
      .all(
        input.remote,
        input.project,
        input.subscriber,
        claimId,
        targetGeneration,
        processId,
        ownerProcessToken,
      ) as NotificationRow[];
    if (rows.length === 0) {
      throw new CommonsError("runtime wake notification claim is no longer owned", {
        code: "runtime_wake_claim_lost",
      });
    }
    const update = database.prepare(
      `UPDATE runtime_wake_notifications
       SET state = ?, claim_id = NULL, claim_expires_at = NULL, not_before_at = ?,
           claim_target_generation = NULL, claim_owner_pid = NULL, claim_owner_token = NULL,
           claim_child_pid = NULL, claim_child_token = NULL,
           cancel_requested = 0, last_error_code = ?, updated_at = ?, executed_at = NULL
       WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
         AND agent_id = ? AND message_id = ? AND state = 'claimed' AND claim_id = ?
         AND claim_target_generation = ? AND claim_owner_pid = ? AND claim_owner_token = ?
         AND executed_at IS NULL`,
    );
    let pending = 0;
    let failed = 0;
    for (const row of rows) {
      const state = !target || target.enabled !== 1
        ? "cleared"
        : row.attempt_count >= maxAttempts ? "failed" : "pending";
      if (state === "failed") failed += 1;
      else if (state === "pending") pending += 1;
      const result = update.run(
        state,
        seconds + retryAfter,
        errorCode(input.error_code),
        timestamp,
        input.remote,
        input.project,
        input.subscriber,
        row.agent_id,
        row.message_id,
        claimId,
        targetGeneration,
        processId,
        ownerProcessToken,
      );
      if (result.changes !== 1) {
        throw new CommonsError("runtime wake notification claim is no longer owned", {
          code: "runtime_wake_claim_lost",
        });
      }
    }
    return {pending, failed};
  }

  const failClaimTransaction = database.transaction(failOwnedClaim);
  const failClaimsTransaction = database.transaction(
    (inputs: readonly FailRuntimeWakeClaimInput[]): {pending: number; failed: number} => {
      let pending = 0;
      let failed = 0;
      for (const input of inputs) {
        const result = failOwnedClaim(input);
        pending += result.pending;
        failed += result.failed;
      }
      return {pending, failed};
    },
  );

  const upsertTargetTransaction = database.transaction(
    (input: UpsertRuntimeWakeTarget): RuntimeWakeTarget => {
      const target = validateTarget(input);
      const existing = findTarget.get(
        target.remote,
        target.project,
        target.subscriber,
      ) as TargetRow | undefined;
      const reconciliation = database
        .prepare(
          `SELECT agent_id, event_id, window_complete, updated_at
           FROM runtime_wake_reconciliations
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(target.remote, target.project, target.subscriber) as ReconciliationRow | undefined;
      const tombstone = findTombstone.get(
        target.remote,
        target.project,
        target.subscriber,
      ) as TombstoneRow | undefined;
      const activation = findActivation.get(
        target.remote,
        target.project,
        target.subscriber,
      ) as ActivationRow | undefined;
      requireAgentBinding(target.subscriber, target.agent_id, existing?.agent_id);
      requireAgentBinding(target.subscriber, target.agent_id, reconciliation?.agent_id);
      requireAgentBinding(target.subscriber, target.agent_id, tombstone?.agent_id);
      requireAgentBinding(target.subscriber, target.agent_id, activation?.agent_id);
      const generation = (existing?.generation ?? 0) + 1;
      const updatedAt = utcTimestamp(now);
      const seconds = now().getTime() / 1_000;
      database
        .prepare(
          `DELETE FROM runtime_wake_tombstones
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .run(target.remote, target.project, target.subscriber);
      database
        .prepare(
          `INSERT INTO runtime_wake_targets(
             remote_name, project_id, subscriber_id, agent_id, runtime, mode, executable,
             workspace, session_id, timeout_seconds, enabled, generation, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(remote_name, project_id, subscriber_id) DO UPDATE SET
             agent_id = excluded.agent_id, runtime = excluded.runtime, mode = excluded.mode,
             executable = excluded.executable, workspace = excluded.workspace,
             session_id = excluded.session_id, timeout_seconds = excluded.timeout_seconds,
             enabled = excluded.enabled, generation = excluded.generation,
             updated_at = excluded.updated_at`,
        )
        .run(
          target.remote,
          target.project,
          target.subscriber,
          target.agent_id,
          target.runtime,
          target.mode,
          target.executable,
          target.workspace,
          target.session_id,
          target.timeout_seconds,
          target.enabled ? 1 : 0,
          generation,
          updatedAt,
        );
      database
        .prepare(
          `UPDATE runtime_wake_notifications
           SET state = CASE WHEN ? = 1 THEN 'pending' ELSE 'cleared' END,
               claim_id = NULL, claim_expires_at = NULL, claim_target_generation = NULL,
               claim_owner_pid = NULL, claim_owner_token = NULL, claim_child_pid = NULL,
               claim_child_token = NULL, cancel_requested = 0, not_before_at = ?,
               last_error_code = 'runtime_wake_target_changed', updated_at = ?
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
             AND state = 'pending'`,
        )
        .run(
          target.enabled ? 1 : 0,
          seconds,
          updatedAt,
          target.remote,
          target.project,
          target.subscriber,
        );
      database
        .prepare(
          `UPDATE runtime_wake_notifications
           SET claim_expires_at = MIN(
                 COALESCE(claim_expires_at, ?),
                 ?
               ),
               cancel_requested = 1, last_error_code = ?, updated_at = ?
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
             AND state = 'claimed'`,
        )
        .run(
          seconds + targetChangeGraceSeconds,
          seconds + targetChangeGraceSeconds,
          target.enabled ? "runtime_wake_target_changed" : "runtime_wake_target_disabled",
          updatedAt,
          target.remote,
          target.project,
          target.subscriber,
        );
      return targetFromRow(findTarget.get(
        target.remote,
        target.project,
        target.subscriber,
      ) as TargetRow);
    },
  );

  const beginActivationTransaction = database.transaction(
    (input: RuntimeWakeScope & {agent_id: string}): boolean => {
      requireScope(input);
      const agentId = cleanText(input.agent_id, "agent_id");
      const target = findTarget.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as TargetRow | undefined;
      const reconciliation = database
        .prepare(
          `SELECT agent_id, event_id, window_complete, updated_at
           FROM runtime_wake_reconciliations
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(input.remote, input.project, input.subscriber) as ReconciliationRow | undefined;
      const tombstone = findTombstone.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as TombstoneRow | undefined;
      const activation = findActivation.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as ActivationRow | undefined;
      requireAgentBinding(input.subscriber, agentId, target?.agent_id);
      requireAgentBinding(input.subscriber, agentId, reconciliation?.agent_id);
      requireAgentBinding(input.subscriber, agentId, tombstone?.agent_id);
      requireAgentBinding(input.subscriber, agentId, activation?.agent_id);
      database
        .prepare(
          `INSERT INTO runtime_wake_activations(
             remote_name, project_id, subscriber_id, agent_id, started_at
           ) VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(remote_name, project_id, subscriber_id) DO UPDATE SET
             started_at = excluded.started_at`,
        )
        .run(
          input.remote,
          input.project,
          input.subscriber,
          agentId,
          utcTimestamp(now),
        );
      return activation === undefined;
    },
  );

  const completeActivationTransaction = database.transaction(
    (input: RuntimeWakeScope & {agent_id: string}): boolean => {
      requireScope(input);
      const agentId = cleanText(input.agent_id, "agent_id");
      const target = findTarget.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as TargetRow | undefined;
      const reconciliation = database
        .prepare(
          `SELECT agent_id, event_id, window_complete, updated_at
           FROM runtime_wake_reconciliations
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(input.remote, input.project, input.subscriber) as ReconciliationRow | undefined;
      const tombstone = findTombstone.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as TombstoneRow | undefined;
      const activation = findActivation.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as ActivationRow | undefined;
      requireAgentBinding(input.subscriber, agentId, target?.agent_id);
      requireAgentBinding(input.subscriber, agentId, reconciliation?.agent_id);
      requireAgentBinding(input.subscriber, agentId, tombstone?.agent_id);
      requireAgentBinding(input.subscriber, agentId, activation?.agent_id);
      const result = database
        .prepare(
          `DELETE FROM runtime_wake_activations
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?`,
        )
        .run(input.remote, input.project, input.subscriber, agentId);
      return result.changes === 1;
    },
  );

  const restoreReconciliationTransaction = database.transaction(
    (input: RuntimeWakeScope & {agent_id: string}): boolean => {
      requireScope(input);
      const agentId = cleanText(input.agent_id, "agent_id");
      const reconciliation = database
        .prepare(
          `SELECT agent_id, event_id, window_complete, updated_at
           FROM runtime_wake_reconciliations
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(input.remote, input.project, input.subscriber) as ReconciliationRow | undefined;
      const target = findTarget.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as TargetRow | undefined;
      const tombstone = findTombstone.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as TombstoneRow | undefined;
      const activation = findActivation.get(
        input.remote,
        input.project,
        input.subscriber,
      ) as ActivationRow | undefined;
      requireAgentBinding(input.subscriber, agentId, target?.agent_id);
      requireAgentBinding(input.subscriber, agentId, reconciliation?.agent_id);
      requireAgentBinding(input.subscriber, agentId, tombstone?.agent_id);
      requireAgentBinding(input.subscriber, agentId, activation?.agent_id);
      const result = database
        .prepare(
          `DELETE FROM runtime_wake_tombstones
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?`,
        )
        .run(input.remote, input.project, input.subscriber, agentId);
      return result.changes === 1;
    },
  );

  const removeTargetTransaction = database.transaction((
    scope: RuntimeWakeScope & {agent_id: string},
  ): boolean => {
    requireScope(scope);
    const agentId = cleanText(scope.agent_id, "agent_id");
    const target = findTarget.get(
      scope.remote,
      scope.project,
      scope.subscriber,
    ) as TargetRow | undefined;
    const reconciliation = database
      .prepare(
        `SELECT agent_id, event_id, window_complete, updated_at
         FROM runtime_wake_reconciliations
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
      )
      .get(scope.remote, scope.project, scope.subscriber) as ReconciliationRow | undefined;
    const tombstone = findTombstone.get(
      scope.remote,
      scope.project,
      scope.subscriber,
    ) as TombstoneRow | undefined;
    const activation = findActivation.get(
      scope.remote,
      scope.project,
      scope.subscriber,
    ) as ActivationRow | undefined;
    requireAgentBinding(scope.subscriber, agentId, target?.agent_id);
    requireAgentBinding(scope.subscriber, agentId, reconciliation?.agent_id);
    requireAgentBinding(scope.subscriber, agentId, tombstone?.agent_id);
    requireAgentBinding(scope.subscriber, agentId, activation?.agent_id);
    const timestamp = utcTimestamp(now);
    const deadline = now().getTime() / 1_000 + targetChangeGraceSeconds;
    database
      .prepare(
        `INSERT INTO runtime_wake_tombstones(
           remote_name, project_id, subscriber_id, agent_id, removed_at
         ) VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(remote_name, project_id, subscriber_id) DO UPDATE SET
           agent_id = excluded.agent_id,
           removed_at = excluded.removed_at`,
      )
      .run(scope.remote, scope.project, scope.subscriber, agentId, timestamp);
    database
      .prepare(
        `DELETE FROM runtime_wake_activations
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND agent_id = ?`,
      )
      .run(scope.remote, scope.project, scope.subscriber, agentId);
    database
      .prepare(
        `UPDATE runtime_wake_notifications
         SET state = 'cleared', claim_id = NULL, claim_expires_at = NULL,
             claim_target_generation = NULL, claim_owner_pid = NULL,
             claim_owner_token = NULL, claim_child_pid = NULL, claim_child_token = NULL,
             cancel_requested = 0, last_error_code = 'runtime_wake_target_removed', updated_at = ?
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'pending'`,
      )
      .run(timestamp, scope.remote, scope.project, scope.subscriber);
    database
      .prepare(
        `UPDATE runtime_wake_notifications
         SET claim_expires_at = MIN(COALESCE(claim_expires_at, ?), ?),
             cancel_requested = 1, last_error_code = 'runtime_wake_target_removed', updated_at = ?
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed'`,
      )
      .run(deadline, deadline, timestamp, scope.remote, scope.project, scope.subscriber);
    const result = database
      .prepare(
        `DELETE FROM runtime_wake_targets
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
      )
      .run(scope.remote, scope.project, scope.subscriber);
    return result.changes === 1;
  });

  function requireOwnedSessionLock(input: {
    runtime: RuntimeWakeRuntime;
    session_id: string;
    lock_id: string;
    fencing_epoch: number;
  }): {runtime: RuntimeWakeRuntime; sessionId: string; lockId: string; row: SessionLockRow} {
    const runtime = runtimeValue(input.runtime);
    const sessionId = cleanText(input.session_id, "session_id");
    const lockId = cleanText(input.lock_id, "lock_id");
    const fencingEpoch = positiveInteger(input.fencing_epoch, "fencing_epoch");
    const row = findSessionLock.get(runtime, sessionId) as SessionLockRow | undefined;
    if (
      !row
      || row.state !== "active"
      || row.lock_id !== lockId
      || row.fencing_epoch !== fencingEpoch
      || row.owner_pid !== processId
      || row.owner_token !== ownerProcessToken
    ) {
      throw new CommonsError("runtime wake session lock is no longer owned", {
        code: "runtime_wake_session_lock_lost",
        details: {runtime, session_id: sessionId, fencing_epoch: fencingEpoch},
      });
    }
    return {runtime, sessionId, lockId, row};
  }

  function requireOwnedClaim(input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
  }): {claimId: string; targetGeneration: number; rows: NotificationRow[]} {
    requireScope(input);
    const claimId = cleanText(input.claim_id, "claim_id");
    const targetGeneration = positiveInteger(input.target_generation, "target_generation");
    const target = findTarget.get(input.remote, input.project, input.subscriber) as
      | TargetRow
      | undefined;
    if (!target || target.enabled !== 1 || target.generation !== targetGeneration) {
      throw new CommonsError("runtime wake target changed while delivery was in progress", {
        code: "runtime_wake_claim_lost",
        details: {target_generation: targetGeneration},
      });
    }
    const rows = database
      .prepare(
        `SELECT * FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
           AND claim_owner_pid = ? AND claim_owner_token = ? AND cancel_requested = 0
         ORDER BY first_event_id ASC, message_id ASC`,
      )
      .all(
        input.remote,
        input.project,
        input.subscriber,
        claimId,
        targetGeneration,
        processId,
        ownerProcessToken,
      ) as NotificationRow[];
    if (rows.length === 0) {
      throw new CommonsError("runtime wake notification claim is no longer owned", {
        code: "runtime_wake_claim_lost",
      });
    }
    return {claimId, targetGeneration, rows};
  }

  function claimResult(
    scope: RuntimeWakeScope,
    claimId: string,
    targetGeneration: number,
  ): RuntimeWakeClaim {
    const rows = database
      .prepare(
        `SELECT * FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
         ORDER BY first_event_id ASC, message_id ASC`,
      )
      .all(
        scope.remote,
        scope.project,
        scope.subscriber,
        claimId,
        targetGeneration,
      ) as NotificationRow[];
    if (rows.length === 0 || rows[0]!.claim_expires_at === null) {
      throw new CommonsError("runtime wake notification claim is no longer owned", {
        code: "runtime_wake_claim_lost",
      });
    }
    return {
      ...scope,
      claim_id: claimId,
      claim_expires_at: rows[0]!.claim_expires_at,
      target_generation: targetGeneration,
      notifications: rows.map(notificationFromRow),
    };
  }

  const renewClaimTransaction = database.transaction((input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
    claim_ttl_seconds?: number;
  }): RuntimeWakeClaim => {
    const owned = requireOwnedClaim(input);
    const ttl = positiveInteger(
      input.claim_ttl_seconds ?? defaultClaimTtlSeconds,
      "claim_ttl_seconds",
      maximumSessionLockTtlSeconds,
    );
    const expiresAt = now().getTime() / 1_000 + ttl;
    const timestamp = utcTimestamp(now);
    const result = database
      .prepare(
        `UPDATE runtime_wake_notifications
         SET claim_expires_at = ?, updated_at = ?
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
           AND claim_owner_pid = ? AND claim_owner_token = ? AND cancel_requested = 0`,
      )
      .run(
        expiresAt,
        timestamp,
        input.remote,
        input.project,
        input.subscriber,
        owned.claimId,
        owned.targetGeneration,
        processId,
        ownerProcessToken,
      );
    if (result.changes !== owned.rows.length) {
      throw new CommonsError("runtime wake notification claim is no longer owned", {
        code: "runtime_wake_claim_lost",
      });
    }
    return claimResult(input, owned.claimId, owned.targetGeneration);
  });

  const attachClaimProcessTransaction = database.transaction((input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
    child_pid: number;
    child_token: string;
  }): RuntimeWakeClaim => {
    const owned = requireOwnedClaim(input);
    const result = database
      .prepare(
        `UPDATE runtime_wake_notifications
         SET claim_child_pid = ?, claim_child_token = ?, updated_at = ?
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
           AND claim_owner_pid = ? AND claim_owner_token = ? AND cancel_requested = 0`,
      )
      .run(
        input.child_pid,
        input.child_token,
        utcTimestamp(now),
        input.remote,
        input.project,
        input.subscriber,
        owned.claimId,
        owned.targetGeneration,
        processId,
        ownerProcessToken,
      );
    if (result.changes !== owned.rows.length) {
      throw new CommonsError("runtime wake notification claim is no longer owned", {
        code: "runtime_wake_claim_lost",
      });
    }
    return claimResult(input, owned.claimId, owned.targetGeneration);
  });

  function requireClaimOwnership(input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
  }): {claimId: string; targetGeneration: number; rows: NotificationRow[]} {
    requireScope(input);
    const claimId = cleanText(input.claim_id, "claim_id");
    const targetGeneration = positiveInteger(input.target_generation, "target_generation");
    const rows = database
      .prepare(
        `SELECT * FROM runtime_wake_notifications
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
           AND claim_owner_pid = ? AND claim_owner_token = ?
         ORDER BY first_event_id ASC, message_id ASC`,
      )
      .all(
        input.remote,
        input.project,
        input.subscriber,
        claimId,
        targetGeneration,
        processId,
        ownerProcessToken,
      ) as NotificationRow[];
    if (rows.length === 0) {
      throw new CommonsError("runtime wake notification claim is no longer owned", {
        code: "runtime_wake_claim_lost",
      });
    }
    return {claimId, targetGeneration, rows};
  }

  const recordClaimExecutedTransaction = database.transaction((input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
  }): number => {
    const owned = requireClaimOwnership(input);
    if (owned.rows.some((row) => row.claim_child_pid === null || row.claim_child_token === null)) {
      throw new CommonsError("runtime wake execution cannot be recorded before child attachment", {
        code: "runtime_wake_process_identity_unavailable",
      });
    }
    const timestamp = utcTimestamp(now);
    const result = database
      .prepare(
        `UPDATE runtime_wake_notifications
         SET executed_at = COALESCE(executed_at, ?), last_error_code = NULL, updated_at = ?
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
           AND claim_owner_pid = ? AND claim_owner_token = ?
           AND claim_child_pid IS NOT NULL AND claim_child_token IS NOT NULL`,
      )
      .run(
        timestamp,
        timestamp,
        input.remote,
        input.project,
        input.subscriber,
        owned.claimId,
        owned.targetGeneration,
        processId,
        ownerProcessToken,
      );
    if (result.changes !== owned.rows.length) {
      throw new CommonsError("runtime wake execution receipt was not recorded atomically", {
        code: "runtime_wake_claim_lost",
      });
    }
    return result.changes;
  });

  const completeExecutedClaimTransaction = database.transaction((input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
  }): number => {
    const owned = requireClaimOwnership(input);
    if (owned.rows.some((row) => row.executed_at === null)) {
      throw new CommonsError("runtime wake execution receipt is missing", {
        code: "runtime_wake_execution_unrecorded",
      });
    }
    const timestamp = utcTimestamp(now);
    const result = database
      .prepare(
        `UPDATE runtime_wake_notifications
         SET state = 'delivered', claim_id = NULL, claim_expires_at = NULL,
             claim_target_generation = NULL, claim_owner_pid = NULL,
             claim_owner_token = NULL, claim_child_pid = NULL, claim_child_token = NULL,
             cancel_requested = 0, last_error_code = NULL, updated_at = ?, delivered_at = ?
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
           AND claim_owner_pid = ? AND claim_owner_token = ? AND executed_at IS NOT NULL`,
      )
      .run(
        timestamp,
        timestamp,
        input.remote,
        input.project,
        input.subscriber,
        owned.claimId,
        owned.targetGeneration,
        processId,
        ownerProcessToken,
      );
    if (result.changes !== owned.rows.length) {
      throw new CommonsError("runtime wake execution receipt was not settled atomically", {
        code: "runtime_wake_claim_lost",
      });
    }
    return result.changes;
  });

  function completeOwnedClaim(input: RuntimeWakeScope & {
    claim_id: string;
    target_generation: number;
  }): number {
    const owned = requireOwnedClaim(input);
    const timestamp = utcTimestamp(now);
    const result = database
      .prepare(
        `UPDATE runtime_wake_notifications
         SET state = 'delivered', claim_id = NULL, claim_expires_at = NULL,
             claim_target_generation = NULL, claim_owner_pid = NULL,
             claim_owner_token = NULL, claim_child_pid = NULL, claim_child_token = NULL,
             cancel_requested = 0, last_error_code = NULL, updated_at = ?, delivered_at = ?
         WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
           AND state = 'claimed' AND claim_id = ? AND claim_target_generation = ?
           AND claim_owner_pid = ? AND claim_owner_token = ? AND cancel_requested = 0`,
      )
      .run(
        timestamp,
        timestamp,
        input.remote,
        input.project,
        input.subscriber,
        owned.claimId,
        owned.targetGeneration,
        processId,
        ownerProcessToken,
      );
    if (result.changes !== owned.rows.length) {
      throw new CommonsError("runtime wake notification claim is no longer owned", {
        code: "runtime_wake_claim_lost",
      });
    }
    return result.changes;
  }

  const completeClaimTransaction = database.transaction(completeOwnedClaim);
  const completeClaimsTransaction = database.transaction(
    (claims: readonly RuntimeWakeClaim[]): number => {
      let completed = 0;
      for (const claim of claims) completed += completeOwnedClaim(claim);
      return completed;
    },
  );

  return {
    path,
    schemaVersion: () => RUNTIME_WAKE_SCHEMA_VERSION,
    upsertTarget: (input) => upsertTargetTransaction.immediate(input),
    beginActivation: (input) => beginActivationTransaction.immediate(input),
    completeActivation: (input) => completeActivationTransaction.immediate(input),
    restoreReconciliation: (input) => restoreReconciliationTransaction.immediate(input),
    removeTarget: (scope) => removeTargetTransaction.immediate(scope),
    getAgentBinding: (scope) => {
      requireScope(scope);
      const target = findTarget.get(scope.remote, scope.project, scope.subscriber) as
        | TargetRow
        | undefined;
      const reconciliation = database
        .prepare(
          `SELECT agent_id, event_id, window_complete, updated_at
           FROM runtime_wake_reconciliations
           WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?`,
        )
        .get(scope.remote, scope.project, scope.subscriber) as ReconciliationRow | undefined;
      const tombstone = findTombstone.get(
        scope.remote,
        scope.project,
        scope.subscriber,
      ) as TombstoneRow | undefined;
      const activation = findActivation.get(
        scope.remote,
        scope.project,
        scope.subscriber,
      ) as ActivationRow | undefined;
      const bindings = [
        target?.agent_id,
        reconciliation?.agent_id,
        tombstone?.agent_id,
        activation?.agent_id,
      ].filter((value): value is string => value !== undefined);
      const binding = bindings[0];
      if (binding === undefined) return null;
      for (const candidate of bindings.slice(1)) {
        if (candidate !== binding) {
          throw new CommonsError("runtime wake Agent bindings are inconsistent", {
            code: "runtime_wake_binding_corrupt",
            details: {subscriber: scope.subscriber},
            remediation: "Remove the conflicting subscriber state before retrying.",
          });
        }
      }
      return binding;
    },
    activationPending: (scope) => {
      requireScope(scope);
      return findActivation.get(scope.remote, scope.project, scope.subscriber) !== undefined;
    },
    getActivation: (scope) => {
      requireScope(scope);
      const row = findActivation.get(
        scope.remote,
        scope.project,
        scope.subscriber,
      ) as ActivationRow | undefined;
      return row === undefined ? null : activationFromRow(row);
    },
    listActivations: () => {
      const rows = database
        .prepare(
          `SELECT remote_name, project_id, subscriber_id, agent_id, started_at
           FROM runtime_wake_activations
           ORDER BY remote_name ASC, project_id ASC, subscriber_id ASC`,
        )
        .all() as ActivationRow[];
      return rows.map(activationFromRow);
    },
    getTarget: (scope) => {
      requireScope(scope);
      const row = findTarget.get(scope.remote, scope.project, scope.subscriber) as
        | TargetRow
        | undefined;
      return row ? targetFromRow(row) : null;
    },
    listTargets: (enabledOnly = false) => {
      const rows = database
        .prepare(
          `SELECT * FROM runtime_wake_targets ${enabledOnly ? "WHERE enabled = 1" : ""}
           ORDER BY remote_name ASC, project_id ASC, subscriber_id ASC`,
        )
        .all() as TargetRow[];
      return rows.map(targetFromRow);
    },
    reconcileUnreadMessages: (input) => reconcileTransaction.immediate(input),
    listNotifications: (scope, states = []) => {
      requireScope(scope);
      for (const state of states) {
        if (!["pending", "claimed", "delivered", "failed", "cleared"].includes(state)) {
          throw new CommonsError("runtime wake notification state is invalid", {
            code: "invalid_runtime_wake_state",
          });
        }
      }
      const rows = states.length === 0
        ? database
          .prepare(
            `SELECT * FROM runtime_wake_notifications
             WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
             ORDER BY first_event_id ASC, message_id ASC`,
          )
          .all(scope.remote, scope.project, scope.subscriber) as NotificationRow[]
        : database
          .prepare(
            `SELECT * FROM runtime_wake_notifications
             WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?
               AND state IN (${states.map(() => "?").join(", ")})
             ORDER BY first_event_id ASC, message_id ASC`,
          )
          .all(scope.remote, scope.project, scope.subscriber, ...states) as NotificationRow[];
      return rows.map(notificationFromRow);
    },
    claimPending: claimPendingWithLiveness,
    renewClaim: (input) => renewClaimTransaction.immediate(input),
    attachClaimProcess: (input) => {
      const childPid = positiveInteger(input.child_pid, "child_pid");
      const childToken = processIdentityToken(childPid);
      if (childToken === null) {
        throw new CommonsError("runtime wake child process identity is unavailable", {
          code: "runtime_wake_process_identity_unavailable",
          details: {child_pid: childPid},
        });
      }
      return attachClaimProcessTransaction.immediate({
        ...input,
        child_pid: childPid,
        child_token: childToken,
      });
    },
    recordClaimExecuted: (scope, rawClaimId, rawTargetGeneration) =>
      recordClaimExecutedTransaction.immediate({
        ...scope,
        claim_id: rawClaimId,
        target_generation: rawTargetGeneration,
      }),
    completeExecutedClaim: (scope, rawClaimId, rawTargetGeneration) =>
      completeExecutedClaimTransaction.immediate({
        ...scope,
        claim_id: rawClaimId,
        target_generation: rawTargetGeneration,
      }),
    completeClaim: (scope, rawClaimId, rawTargetGeneration) =>
      completeClaimTransaction.immediate({
        ...scope,
        claim_id: rawClaimId,
        target_generation: rawTargetGeneration,
      }),
    completeClaims: (claims) => completeClaimsTransaction.immediate(claims),
    failClaim: (input) => failClaimTransaction.immediate(input),
    failClaims: (inputs) => failClaimsTransaction.immediate(inputs),
    acquireSessionLock: (input) => acquireSessionLockTransaction.immediate(input),
    attachSessionProcess: (input) => {
      const owned = requireOwnedSessionLock(input);
      const seconds = now().getTime() / 1_000;
      if ((owned.row.expires_at ?? 0) <= seconds) {
        throw new CommonsError("runtime wake session lock expired before process start", {
          code: "runtime_wake_session_lock_lost",
        });
      }
      const childPid = positiveInteger(input.child_pid, "child_pid");
      const childToken = processIdentityToken(childPid);
      if (childToken === null) {
        throw new CommonsError("runtime wake child process identity is unavailable", {
          code: "runtime_wake_process_identity_unavailable",
          details: {child_pid: childPid},
        });
      }
      const result = database
        .prepare(
          `UPDATE runtime_wake_session_locks
           SET child_pid = ?, child_token = ?, heartbeat_at = ?
           WHERE runtime = ? AND session_id = ? AND state = 'active'
             AND lock_id = ? AND fencing_epoch = ?`,
        )
        .run(
          childPid,
          childToken,
          utcTimestamp(now),
          owned.runtime,
          owned.sessionId,
          owned.lockId,
          input.fencing_epoch,
        );
      if (result.changes !== 1) {
        throw new CommonsError("runtime wake session lock is no longer owned", {
          code: "runtime_wake_session_lock_lost",
        });
      }
      return sessionLockFromRow(findSessionLock.get(
        owned.runtime,
        owned.sessionId,
      ) as SessionLockRow);
    },
    renewSessionLock: (input) => {
      const owned = requireOwnedSessionLock(input);
      const ttl = sessionLockTtlSeconds(input.ttl_seconds);
      const seconds = now().getTime() / 1_000;
      const result = database
        .prepare(
          `UPDATE runtime_wake_session_locks
           SET heartbeat_at = ?, expires_at = ?
           WHERE runtime = ? AND session_id = ? AND state = 'active'
             AND lock_id = ? AND fencing_epoch = ?`,
        )
        .run(
          utcTimestamp(now),
          seconds + ttl,
          owned.runtime,
          owned.sessionId,
          owned.lockId,
          input.fencing_epoch,
        );
      if (result.changes !== 1) {
        throw new CommonsError("runtime wake session lock is no longer owned", {
          code: "runtime_wake_session_lock_lost",
        });
      }
      return sessionLockFromRow(findSessionLock.get(
        owned.runtime,
        owned.sessionId,
      ) as SessionLockRow);
    },
    releaseSessionLock: (input) => {
      const owned = requireOwnedSessionLock(input);
      const timestamp = utcTimestamp(now);
      const result = database
        .prepare(
          `UPDATE runtime_wake_session_locks
           SET state = 'released', lock_id = NULL, owner_pid = NULL, owner_token = NULL,
               child_pid = NULL, child_token = NULL,
               heartbeat_at = ?, expires_at = NULL, released_at = ?
           WHERE runtime = ? AND session_id = ? AND state = 'active'
             AND lock_id = ? AND fencing_epoch = ?`,
        )
        .run(
          timestamp,
          timestamp,
          owned.runtime,
          owned.sessionId,
          owned.lockId,
          input.fencing_epoch,
        );
      if (result.changes !== 1) {
        throw new CommonsError("runtime wake session lock is no longer owned", {
          code: "runtime_wake_session_lock_lost",
        });
      }
      return sessionLockFromRow(findSessionLock.get(
        owned.runtime,
        owned.sessionId,
      ) as SessionLockRow);
    },
    getSessionLock: (runtime, rawSessionId) => {
      const normalizedRuntime = runtimeValue(runtime);
      const sessionId = cleanText(rawSessionId, "session_id");
      const row = findSessionLock.get(normalizedRuntime, sessionId) as SessionLockRow | undefined;
      return row ? sessionLockFromRow(row) : null;
    },
    close: () => database.close(),
  };
}
