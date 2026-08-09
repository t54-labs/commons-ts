import Database from "better-sqlite3";
import {createHash, randomUUID} from "node:crypto";
import {chmodSync, existsSync} from "node:fs";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson, canonicalResourceId, makeCommonsId, utcTimestamp} from "../core/index.js";
import type {CanonicalAgentRuntime} from "../runtime/index.js";
import {createMigrationStatementRunner} from "../storage/migration-runner.js";
import type {
  MigrationFaultInjector,
  MigrationStatementRunner,
} from "../storage/migration-runner.js";
import {
  parseRuntimeHookEnvelope,
  parseRuntimeHookResult,
  type RuntimeHookEnvelope,
  type RuntimeHookEventName,
  type RuntimeHookResult,
} from "./protocol.js";

export const RUNTIME_HOOK_STATE_SCHEMA_VERSION = 3;

const RUNTIME_HOOK_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_hook_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_sessions (
  runtime TEXT NOT NULL,
  session_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('local', 'remote')),
  remote_name TEXT,
  project_id TEXT,
  user_slug TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  contact_code TEXT,
  lifecycle_state TEXT NOT NULL DEFAULT 'active'
    CHECK(lifecycle_state IN ('active', 'cleaning', 'closed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(runtime, session_id, workspace)
);

CREATE TABLE IF NOT EXISTS runtime_hook_invocations (
  invocation_id TEXT PRIMARY KEY,
  envelope_digest TEXT NOT NULL,
  runtime TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('processing', 'completed')),
  claim_id TEXT,
  claim_expires_at REAL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runtime_hook_invocations_session
  ON runtime_hook_invocations(runtime, session_id, updated_at);

-- Additive companion state: legacy schema-v3 binaries ignore this table and
-- continue parsing the unchanged closed V1 result JSON.
CREATE TABLE IF NOT EXISTS runtime_hook_attention_replays (
  invocation_id TEXT PRIMARY KEY,
  notification_count INTEGER NOT NULL CHECK(notification_count >= 0),
  result_digest TEXT NOT NULL,
  replay_until REAL NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const RUNTIME_HOOK_LEASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_session_leases (
  runtime TEXT NOT NULL,
  session_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('read', 'write', 'exclusive', 'maintenance')),
  holder_agent_id TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL,
  expires_at REAL NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(runtime, session_id, workspace, resource_id),
  UNIQUE(lease_id)
);

CREATE INDEX IF NOT EXISTS idx_runtime_session_leases_session
  ON runtime_session_leases(runtime, session_id, workspace, resource_id);
`;

export type RuntimeSessionMode = "local" | "remote";
export type RuntimeSessionLifecycleState = "active" | "cleaning" | "closed";

export interface ReserveRuntimeSessionInput {
  runtime: CanonicalAgentRuntime;
  session_id: string;
  workspace: string;
  mode: RuntimeSessionMode;
  remote: string | null;
  project: string | null;
  user_slug: string;
  handle: string;
}

export interface RuntimeSessionReservation extends ReserveRuntimeSessionInput {
  created: boolean;
  agent_id: string;
  contact_code: string | null;
  lifecycle_state: RuntimeSessionLifecycleState;
  created_at: string;
  updated_at: string;
}

export interface SaveRuntimeSessionIdentityInput {
  runtime: CanonicalAgentRuntime;
  session_id: string;
  workspace: string;
  agent_id: string;
  handle: string;
  contact_code: string | null;
}

export interface RuntimeSessionKey {
  runtime: CanonicalAgentRuntime;
  session_id: string;
  workspace: string;
}

export type RuntimeSessionLeaseMode = "write" | "exclusive" | "maintenance";

export interface SaveRuntimeSessionLeaseInput extends RuntimeSessionKey {
  resource_id: string;
  lease_id: string;
  mode: RuntimeSessionLeaseMode;
  holder_agent_id: string;
  fencing_epoch: number;
  expires_at: number;
}

export interface DeleteRuntimeSessionLeaseInput extends RuntimeSessionKey {
  resource_id: string;
  lease_id: string;
  fencing_epoch: number;
}

export interface RuntimeSessionLeaseRecord extends SaveRuntimeSessionLeaseInput {
  created_at: string;
  updated_at: string;
}

export type RuntimeHookInvocationBegin =
  | {
      kind: "claimed";
      claim_id: string;
      claim_expires_at: number;
      reclaimed: boolean;
      previous_attention?: RuntimeHookAttentionReplay;
    }
  | {kind: "in_progress"; claim_expires_at: number}
  | {kind: "replay"; result: RuntimeHookResult};

export interface RuntimeHookAttentionReplay {
  notification_count: number;
  replay_until: number;
}

export interface CompleteRuntimeHookInvocationOptions {
  nextTurnNotificationCount?: number;
}

export interface RuntimeHookStateStore {
  readonly path: string;
  schemaVersion(): number;
  reserveSession(input: ReserveRuntimeSessionInput): RuntimeSessionReservation;
  saveSessionIdentity(input: SaveRuntimeSessionIdentityInput): RuntimeSessionReservation;
  sessionLifecycleState(input: RuntimeSessionKey): RuntimeSessionLifecycleState;
  assertSessionActive(input: RuntimeSessionKey): void;
  resumeSession(input: RuntimeSessionKey): RuntimeSessionLifecycleState;
  beginSessionCleanup(input: RuntimeSessionKey): RuntimeSessionLifecycleState;
  completeSessionCleanup(input: RuntimeSessionKey): RuntimeSessionLifecycleState;
  saveSessionLease(input: SaveRuntimeSessionLeaseInput): RuntimeSessionLeaseRecord;
  listSessionLeases(input: RuntimeSessionKey): RuntimeSessionLeaseRecord[];
  deleteSessionLease(input: DeleteRuntimeSessionLeaseInput): boolean;
  beginInvocation(envelope: RuntimeHookEnvelope): RuntimeHookInvocationBegin;
  renewInvocationClaim(invocationId: string, claimId: string): number;
  completeInvocation(
    invocationId: string,
    claimId: string,
    result: RuntimeHookResult,
    options?: CompleteRuntimeHookInvocationOptions,
  ): void;
  abandonInvocation(invocationId: string, claimId: string): void;
  close(): void;
}

interface RuntimeSessionRow {
  runtime: CanonicalAgentRuntime;
  session_id: string;
  workspace: string;
  mode: RuntimeSessionMode;
  remote_name: string | null;
  project_id: string | null;
  user_slug: string;
  agent_id: string;
  handle: string;
  contact_code: string | null;
  lifecycle_state: RuntimeSessionLifecycleState;
  created_at: string;
  updated_at: string;
}

interface RuntimeInvocationRow {
  invocation_id: string;
  envelope_digest: string;
  runtime: CanonicalAgentRuntime;
  session_id: string;
  event: RuntimeHookEventName;
  state: "processing" | "completed";
  claim_id: string | null;
  claim_expires_at: number | null;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

interface RuntimeHookAttentionRow {
  invocation_id: string;
  notification_count: number;
  result_digest: string;
  replay_until: number;
  updated_at: string;
}

type RuntimeSessionLeaseRow = RuntimeSessionLeaseRecord;

export interface OpenRuntimeHookStateStoreOptions {
  paths: CommonsPaths;
  attentionReplaySeconds?: number;
  claimTtlSeconds?: number;
  makeAgentId?: () => string;
  makeClaimId?: () => string;
  now?: () => Date;
  nowSeconds?: () => number;
  migrationFaultInjector?: MigrationFaultInjector;
}

function nonEmpty(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new CommonsError(`runtime hook ${field} is required`, {
      code: "runtime_hook_state_invalid",
      details: {field},
    });
  }
  return normalized;
}

function setPrivateMode(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
}

function sessionFromRow(row: RuntimeSessionRow, created: boolean): RuntimeSessionReservation {
  return {
    runtime: row.runtime,
    session_id: row.session_id,
    workspace: row.workspace,
    mode: row.mode,
    remote: row.remote_name,
    project: row.project_id,
    user_slug: row.user_slug,
    agent_id: row.agent_id,
    handle: row.handle,
    contact_code: row.contact_code,
    lifecycle_state: row.lifecycle_state,
    created,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function digestEnvelope(envelope: RuntimeHookEnvelope): string {
  // Native hooks do not provide a stable delivery timestamp. Observation time
  // is diagnostic metadata, not part of an invocation's semantic identity.
  return createHash("sha256")
    .update(canonicalJson({...envelope, occurred_at: "1970-01-01T00:00:00Z"}))
    .digest("hex");
}

function digestResultJson(serialized: string): string {
  return createHash("sha256").update(serialized).digest("hex");
}

function persistedResult(row: RuntimeInvocationRow): RuntimeHookResult {
  if (!row.result_json) {
    throw new CommonsError("completed runtime hook has no persisted result", {
      code: "runtime_hook_state_corrupt",
      details: {invocation_id: row.invocation_id},
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(row.result_json);
  } catch (error: unknown) {
    throw new CommonsError("persisted runtime-hook result is invalid JSON", {
      code: "runtime_hook_state_corrupt",
      details: {invocation_id: row.invocation_id},
      cause: error,
    });
  }
  const result = parseRuntimeHookResult(value);
  return {...result, status: "replayed"};
}

export function openRuntimeHookStateStore(
  options: OpenRuntimeHookStateStoreOptions,
): RuntimeHookStateStore {
  ensureBaseDirectories(options.paths);
  const path = options.paths.runtimeHookDatabase;
  const database = new Database(path, {timeout: 30_000});
  const now = options.now ?? (() => new Date());
  const nowSeconds = options.nowSeconds ?? (() => now().getTime() / 1_000);
  const claimTtlSeconds = options.claimTtlSeconds ?? 60;
  if (!Number.isFinite(claimTtlSeconds) || claimTtlSeconds <= 0) {
    database.close();
    throw new RangeError("claimTtlSeconds must be positive");
  }
  const attentionReplaySeconds = options.attentionReplaySeconds ?? 60;
  if (
    !Number.isFinite(attentionReplaySeconds)
    || attentionReplaySeconds <= 0
    || attentionReplaySeconds > 600
  ) {
    database.close();
    throw new RangeError("attentionReplaySeconds must be between 1 and 600");
  }
  const makeAgentId = options.makeAgentId ?? (() => makeCommonsId("agent"));
  const makeClaimId = options.makeClaimId ?? (() => `claim_${randomUUID().replaceAll("-", "")}`);
  let schemaVersion = RUNTIME_HOOK_STATE_SCHEMA_VERSION;

  function protectDatabaseFiles(): void {
    for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
      if (existsSync(candidate)) setPrivateMode(candidate);
    }
  }

  function ensureSessionLifecycleColumn(migration: MigrationStatementRunner): void {
    const columns = database
      .prepare("PRAGMA table_info(runtime_sessions)")
      .all() as Array<{name: string}>;
    if (columns.some((column) => column.name === "lifecycle_state")) return;
    migration.execScript(
      "session-lifecycle-column",
      `ALTER TABLE runtime_sessions
       ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'active'
         CHECK(lifecycle_state IN ('active', 'cleaning', 'closed'));`,
    );
  }

  try {
    protectDatabaseFiles();
    database.pragma("journal_mode = WAL");
    database.pragma("busy_timeout = 5000");
    protectDatabaseFiles();
    const migration = createMigrationStatementRunner({
      database,
      store: "runtime-hook",
      faultInjector: options.migrationFaultInjector,
    });
    database.transaction(() => {
      migration.execScript("base-schema", RUNTIME_HOOK_STATE_SCHEMA);
      const version = database
        .prepare("SELECT value FROM runtime_hook_meta WHERE key = 'schema_version'")
        .pluck()
        .get();
      if (version === undefined) {
        migration.execScript("lease-schema", RUNTIME_HOOK_LEASE_SCHEMA);
        migration.run("schema-version.insert", () =>
          database
            .prepare("INSERT INTO runtime_hook_meta(key, value) VALUES('schema_version', ?)")
            .run(String(RUNTIME_HOOK_STATE_SCHEMA_VERSION)),
        );
      } else if (Number(version) === 1 || Number(version) === 2) {
        migration.execScript("lease-schema", RUNTIME_HOOK_LEASE_SCHEMA);
        ensureSessionLifecycleColumn(migration);
        migration.run("schema-version.update", () =>
          database
            .prepare("UPDATE runtime_hook_meta SET value = ? WHERE key = 'schema_version'")
            .run(String(RUNTIME_HOOK_STATE_SCHEMA_VERSION)),
        );
        schemaVersion = RUNTIME_HOOK_STATE_SCHEMA_VERSION;
      } else if (Number(version) !== RUNTIME_HOOK_STATE_SCHEMA_VERSION) {
        throw new CommonsError(`unsupported runtime hook state schema version: ${String(version)}`, {
          code: "unsupported_schema_version",
          details: {path, expected: RUNTIME_HOOK_STATE_SCHEMA_VERSION, actual: version},
        });
      } else {
        migration.execScript("lease-schema", RUNTIME_HOOK_LEASE_SCHEMA);
        schemaVersion = Number(version);
      }
    }).immediate();
    protectDatabaseFiles();
  } catch (error: unknown) {
    database.close();
    protectDatabaseFiles();
    throw error;
  }

  const findAttentionReplay = database.prepare(
    "SELECT * FROM runtime_hook_attention_replays WHERE invocation_id = ?",
  );
  const deleteAttentionReplay = database.prepare(
    "DELETE FROM runtime_hook_attention_replays WHERE invocation_id = ?",
  );

  function previousAttention(
    invocation: RuntimeInvocationRow,
    seconds: number,
  ): RuntimeHookAttentionReplay | undefined {
    const attention = findAttentionReplay.get(invocation.invocation_id) as
      | RuntimeHookAttentionRow
      | undefined;
    if (attention === undefined) return undefined;
    if (
      invocation.result_json === null
      || attention.result_digest !== digestResultJson(invocation.result_json)
      || attention.replay_until <= seconds
    ) {
      deleteAttentionReplay.run(invocation.invocation_id);
      return undefined;
    }
    return {
      notification_count: attention.notification_count,
      replay_until: attention.replay_until,
    };
  }

  const reserveSessionTransaction = database.transaction(
    (input: ReserveRuntimeSessionInput): RuntimeSessionReservation => {
      const sessionId = nonEmpty(input.session_id, "session_id");
      const workspace = nonEmpty(input.workspace, "workspace");
      const userSlug = nonEmpty(input.user_slug, "user_slug");
      const handle = nonEmpty(input.handle, "handle");
      const remote = input.remote?.trim() || null;
      const project = input.project?.trim() || null;
      if (input.mode === "remote" && (!remote || !project)) {
        throw new CommonsError("remote runtime session requires a Relay and Project", {
          code: "runtime_hook_state_invalid",
        });
      }
      if (input.mode === "local" && (remote !== null || project !== null)) {
        throw new CommonsError("local runtime session must not include a Relay or Project", {
          code: "runtime_hook_state_invalid",
        });
      }
      const sessions = database
        .prepare(
          `SELECT * FROM runtime_sessions
           WHERE runtime = ? AND session_id = ?`,
        )
        .all(input.runtime, sessionId) as RuntimeSessionRow[];
      if (sessions.some((session) => session.workspace !== workspace)) {
        throw new CommonsError("runtime session workspace changed after Agent reservation", {
          code: "runtime_session_workspace_changed",
          details: {runtime: input.runtime, session_id: sessionId, workspace},
          remediation: "Start a new Agent session in the new workspace.",
        });
      }
      const existing = sessions[0];
      if (existing) {
        if (
          existing.mode !== input.mode
          || existing.remote_name !== remote
          || existing.project_id !== project
        ) {
          throw new CommonsError("runtime session scope changed after Agent reservation", {
            code: "runtime_session_scope_changed",
            details: {runtime: input.runtime, session_id: sessionId, workspace},
            remediation: "Restart the Agent session after changing Commons scope.",
          });
        }
        if (existing.user_slug !== userSlug) {
          throw new CommonsError("runtime session human owner changed after Agent reservation", {
            code: "runtime_session_owner_changed",
            details: {runtime: input.runtime, session_id: sessionId, workspace},
            remediation: "Restart the Agent session after changing the Commons user.",
          });
        }
        return sessionFromRow(existing, false);
      }

      const timestamp = utcTimestamp(now);
      const agentId = nonEmpty(makeAgentId(), "agent_id");
      database
        .prepare(
          `INSERT INTO runtime_sessions(
             runtime, session_id, workspace, mode, remote_name, project_id, user_slug,
             agent_id, handle, contact_code, created_at, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          input.runtime,
          sessionId,
          workspace,
          input.mode,
          remote,
          project,
          userSlug,
          agentId,
          handle,
          timestamp,
          timestamp,
        );
      const row = database
        .prepare(
          `SELECT * FROM runtime_sessions
           WHERE runtime = ? AND session_id = ? AND workspace = ?`,
        )
        .get(input.runtime, sessionId, workspace) as RuntimeSessionRow;
      return sessionFromRow(row, true);
    },
  );

  const saveSessionIdentityTransaction = database.transaction(
    (input: SaveRuntimeSessionIdentityInput): RuntimeSessionReservation => {
      const runtime = input.runtime;
      const sessionId = nonEmpty(input.session_id, "session_id");
      const workspace = nonEmpty(input.workspace, "workspace");
      const agentId = nonEmpty(input.agent_id, "agent_id");
      const handle = nonEmpty(input.handle, "handle");
      const contactCode = input.contact_code?.trim() || null;
      const existing = database
        .prepare(
          `SELECT * FROM runtime_sessions
           WHERE runtime = ? AND session_id = ? AND workspace = ?`,
        )
        .get(runtime, sessionId, workspace) as RuntimeSessionRow | undefined;
      if (!existing) {
        throw new CommonsError("runtime session identity was not reserved", {
          code: "runtime_session_not_reserved",
        });
      }
      if (existing.agent_id !== agentId) {
        throw new CommonsError("runtime session Agent id does not match its reservation", {
          code: "runtime_session_identity_conflict",
        });
      }
      const timestamp = utcTimestamp(now);
      database
        .prepare(
          `UPDATE runtime_sessions
           SET handle = ?, contact_code = ?, updated_at = ?
           WHERE runtime = ? AND session_id = ? AND workspace = ?`,
        )
        .run(handle, contactCode, timestamp, runtime, sessionId, workspace);
      const row = database
        .prepare(
          `SELECT * FROM runtime_sessions
           WHERE runtime = ? AND session_id = ? AND workspace = ?`,
        )
        .get(runtime, sessionId, workspace) as RuntimeSessionRow;
      return sessionFromRow(row, false);
    },
  );

  function sessionRow(input: RuntimeSessionKey): RuntimeSessionRow {
    const runtime = input.runtime;
    const sessionId = nonEmpty(input.session_id, "session_id");
    const workspace = nonEmpty(input.workspace, "workspace");
    const row = database
      .prepare(
        `SELECT * FROM runtime_sessions
         WHERE runtime = ? AND session_id = ? AND workspace = ?`,
      )
      .get(runtime, sessionId, workspace) as RuntimeSessionRow | undefined;
    if (!row) {
      throw new CommonsError("runtime session identity was not reserved", {
        code: "runtime_session_not_reserved",
      });
    }
    return row;
  }

  function activeSession(input: RuntimeSessionKey): RuntimeSessionRow {
    const session = sessionRow(input);
    if (session.lifecycle_state !== "active") {
      throw new CommonsError("runtime session is not active", {
        code: "runtime_session_not_active",
        details: {
          runtime: session.runtime,
          session_id: session.session_id,
          workspace: session.workspace,
          lifecycle_state: session.lifecycle_state,
        },
        remediation: "Start a new Agent session before performing more work.",
      });
    }
    return session;
  }

  const beginSessionCleanupTransaction = database.transaction(
    (input: RuntimeSessionKey): RuntimeSessionLifecycleState => {
      const session = sessionRow(input);
      if (session.lifecycle_state !== "active") return session.lifecycle_state;
      const currentSeconds = nowSeconds();
      if (!Number.isFinite(currentSeconds)) {
        throw new CommonsError("runtime session cleanup clock is invalid", {
          code: "invalid_clock",
        });
      }
      const activeTool = database
        .prepare(
          `SELECT invocation_id FROM runtime_hook_invocations
           WHERE runtime = ? AND session_id = ? AND event = 'tool_before'
             AND state = 'processing' AND claim_expires_at > ?
           ORDER BY created_at, invocation_id
           LIMIT 1`,
        )
        .pluck()
        .get(session.runtime, session.session_id, currentSeconds) as string | undefined;
      if (activeTool) {
        throw new CommonsError("a protected runtime operation is still running", {
          code: "runtime_session_operation_in_progress",
          details: {
            runtime: session.runtime,
            session_id: session.session_id,
            workspace: session.workspace,
            invocation_id: activeTool,
          },
          remediation: "Retry terminal cleanup after the pre-tool hook completes.",
        });
      }
      database
        .prepare(
          `UPDATE runtime_sessions SET lifecycle_state = 'cleaning', updated_at = ?
           WHERE runtime = ? AND session_id = ? AND workspace = ?
             AND lifecycle_state = 'active'`,
        )
        .run(
          utcTimestamp(now),
          session.runtime,
          session.session_id,
          session.workspace,
        );
      return "cleaning";
    },
  );

  const resumeSessionTransaction = database.transaction(
    (input: RuntimeSessionKey): RuntimeSessionLifecycleState => {
      const session = sessionRow(input);
      if (session.lifecycle_state === "active") return "active";
      if (session.lifecycle_state === "cleaning") {
        throw new CommonsError("runtime session cleanup is still in progress", {
          code: "runtime_session_cleanup_in_progress",
          details: {
            runtime: session.runtime,
            session_id: session.session_id,
            workspace: session.workspace,
          },
          remediation: "Retry the resume after terminal cleanup completes.",
        });
      }
      const persisted = database
        .prepare(
          `SELECT COUNT(*) FROM runtime_session_leases
           WHERE runtime = ? AND session_id = ? AND workspace = ?`,
        )
        .pluck()
        .get(session.runtime, session.session_id, session.workspace) as number;
      if (persisted !== 0) {
        throw new CommonsError("closed runtime session still has persisted ownership", {
          code: "runtime_session_resume_unsafe",
          details: {persisted_lease_count: persisted},
          remediation: "Reconcile the session's fenced leases before resuming it.",
        });
      }
      database
        .prepare(
          `UPDATE runtime_sessions SET lifecycle_state = 'active', updated_at = ?
           WHERE runtime = ? AND session_id = ? AND workspace = ?
             AND lifecycle_state = 'closed'`,
        )
        .run(
          utcTimestamp(now),
          session.runtime,
          session.session_id,
          session.workspace,
        );
      return "active";
    },
  );

  const completeSessionCleanupTransaction = database.transaction(
    (input: RuntimeSessionKey): RuntimeSessionLifecycleState => {
      const session = sessionRow(input);
      if (session.lifecycle_state === "closed") return "closed";
      if (session.lifecycle_state !== "cleaning") {
        throw new CommonsError("runtime session cleanup has not started", {
          code: "runtime_session_cleanup_not_started",
        });
      }
      const persisted = database
        .prepare(
          `SELECT COUNT(*) FROM runtime_session_leases
           WHERE runtime = ? AND session_id = ? AND workspace = ?`,
        )
        .pluck()
        .get(session.runtime, session.session_id, session.workspace) as number;
      if (persisted !== 0) {
        throw new CommonsError("runtime session cleanup still has persisted ownership", {
          code: "runtime_cleanup_incomplete",
          details: {persisted_lease_count: persisted},
        });
      }
      database
        .prepare(
          `UPDATE runtime_sessions SET lifecycle_state = 'closed', updated_at = ?
           WHERE runtime = ? AND session_id = ? AND workspace = ?
             AND lifecycle_state = 'cleaning'`,
        )
        .run(
          utcTimestamp(now),
          session.runtime,
          session.session_id,
          session.workspace,
        );
      return "closed";
    },
  );

  const saveSessionLeaseTransaction = database.transaction(
    (input: SaveRuntimeSessionLeaseInput): RuntimeSessionLeaseRecord => {
      const session = activeSession(input);
      const resourceId = canonicalResourceId(nonEmpty(input.resource_id, "resource_id"));
      const leaseId = nonEmpty(input.lease_id, "lease_id");
      const holderAgentId = nonEmpty(input.holder_agent_id, "holder_agent_id");
      if (holderAgentId !== session.agent_id) {
        throw new CommonsError("runtime session does not own this lease", {
          code: "runtime_session_lease_owner_conflict",
          details: {resource_id: resourceId, lease_id: leaseId},
        });
      }
      if (!new Set<RuntimeSessionLeaseMode>(["write", "exclusive", "maintenance"]).has(input.mode)) {
        throw new CommonsError("runtime session lease mode is invalid", {
          code: "runtime_hook_state_invalid",
          details: {field: "mode"},
        });
      }
      if (!Number.isSafeInteger(input.fencing_epoch) || input.fencing_epoch < 1) {
        throw new CommonsError("runtime session lease fencing epoch is invalid", {
          code: "runtime_hook_state_invalid",
          details: {field: "fencing_epoch"},
        });
      }
      if (!Number.isFinite(input.expires_at)) {
        throw new CommonsError("runtime session lease expiry is invalid", {
          code: "runtime_hook_state_invalid",
          details: {field: "expires_at"},
        });
      }
      const existing = database
        .prepare(
          `SELECT * FROM runtime_session_leases
           WHERE runtime = ? AND session_id = ? AND workspace = ? AND resource_id = ?`,
        )
        .get(
          session.runtime,
          session.session_id,
          session.workspace,
          resourceId,
        ) as RuntimeSessionLeaseRow | undefined;
      if (
        existing
        && (existing.lease_id !== leaseId || existing.fencing_epoch !== input.fencing_epoch)
      ) {
        throw new CommonsError("runtime session lease no longer matches its persisted grant", {
          code: "runtime_session_lease_conflict",
          details: {
            resource_id: resourceId,
            lease_id: existing.lease_id,
            fencing_epoch: existing.fencing_epoch,
          },
        });
      }
      const timestamp = utcTimestamp(now);
      if (existing) {
        database
          .prepare(
            `UPDATE runtime_session_leases
             SET mode = ?, holder_agent_id = ?, expires_at = ?, updated_at = ?
             WHERE runtime = ? AND session_id = ? AND workspace = ? AND resource_id = ?`,
          )
          .run(
            input.mode,
            holderAgentId,
            input.expires_at,
            timestamp,
            session.runtime,
            session.session_id,
            session.workspace,
            resourceId,
          );
      } else {
        database
          .prepare(
            `INSERT INTO runtime_session_leases(
               runtime, session_id, workspace, resource_id, lease_id, mode,
               holder_agent_id, fencing_epoch, expires_at, created_at, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            session.runtime,
            session.session_id,
            session.workspace,
            resourceId,
            leaseId,
            input.mode,
            holderAgentId,
            input.fencing_epoch,
            input.expires_at,
            timestamp,
            timestamp,
          );
      }
      return database
        .prepare(
          `SELECT * FROM runtime_session_leases
           WHERE runtime = ? AND session_id = ? AND workspace = ? AND resource_id = ?`,
        )
        .get(
          session.runtime,
          session.session_id,
          session.workspace,
          resourceId,
        ) as RuntimeSessionLeaseRow;
    },
  );

  const deleteSessionLeaseTransaction = database.transaction(
    (input: DeleteRuntimeSessionLeaseInput): boolean => {
      const session = sessionRow(input);
      const resourceId = canonicalResourceId(nonEmpty(input.resource_id, "resource_id"));
      const existing = database
        .prepare(
          `SELECT * FROM runtime_session_leases
           WHERE runtime = ? AND session_id = ? AND workspace = ? AND resource_id = ?`,
        )
        .get(
          session.runtime,
          session.session_id,
          session.workspace,
          resourceId,
        ) as RuntimeSessionLeaseRow | undefined;
      if (!existing) return false;
      if (
        existing.lease_id !== input.lease_id
        || existing.fencing_epoch !== input.fencing_epoch
      ) {
        throw new CommonsError("runtime session lease no longer matches the expected grant", {
          code: "runtime_session_lease_conflict",
          details: {
            resource_id: resourceId,
            lease_id: existing.lease_id,
            fencing_epoch: existing.fencing_epoch,
          },
        });
      }
      database
        .prepare(
          `DELETE FROM runtime_session_leases
           WHERE runtime = ? AND session_id = ? AND workspace = ? AND resource_id = ?`,
        )
        .run(session.runtime, session.session_id, session.workspace, resourceId);
      return true;
    },
  );

  const beginInvocationTransaction = database.transaction(
    (rawEnvelope: RuntimeHookEnvelope): RuntimeHookInvocationBegin => {
      const envelope = parseRuntimeHookEnvelope(rawEnvelope);
      const digest = digestEnvelope(envelope);
      const seconds = nowSeconds();
      if (!Number.isFinite(seconds)) {
        throw new CommonsError("runtime hook clock returned an invalid value", {
          code: "invalid_clock",
        });
      }
      if (envelope.event === "session_resume") {
        const sessions = database
          .prepare(
            `SELECT * FROM runtime_sessions
             WHERE runtime = ? AND session_id = ?`,
          )
          .all(envelope.runtime, envelope.session_id) as RuntimeSessionRow[];
        if (sessions.length === 1 && sessions[0]?.lifecycle_state === "cleaning") {
          const cleanupClaimExpiresAt = database
            .prepare(
              `SELECT MAX(claim_expires_at) FROM runtime_hook_invocations
               WHERE runtime = ? AND session_id = ?
                 AND event IN ('task_complete', 'task_cancel', 'runtime_crash', 'session_end')
                 AND state = 'processing' AND claim_expires_at > ?`,
            )
            .pluck()
            .get(envelope.runtime, envelope.session_id, seconds) as number | null;
          if (cleanupClaimExpiresAt !== null) {
            return {kind: "in_progress", claim_expires_at: cleanupClaimExpiresAt};
          }
        }
      }
      const existing = database
        .prepare("SELECT * FROM runtime_hook_invocations WHERE invocation_id = ?")
        .get(envelope.invocation_id) as RuntimeInvocationRow | undefined;
      if (existing) {
        if (existing.envelope_digest !== digest) {
          throw new CommonsError("runtime hook invocation id was replayed with different content", {
            code: "runtime_hook_replay_conflict",
            details: {invocation_id: envelope.invocation_id},
          });
        }
        if (existing.state === "completed") {
          const completedResult = persistedResult(existing);
          const attention = previousAttention(existing, seconds);
          const requiresFreshDecision = (
            (
              envelope.event === "session_resume"
              && (envelope.runtime === "codex" || envelope.runtime === "claude-code")
            )
            || (
              envelope.event === "session_start"
              && (envelope.trigger === "clear" || envelope.trigger === "compact")
            )
            || (envelope.event === "tool_before" && completedResult.decision === "neutral")
          );
          if (!requiresFreshDecision) {
            return {kind: "replay", result: completedResult};
          }
          const claimId = nonEmpty(makeClaimId(), "claim_id");
          const claimExpiresAt = seconds + claimTtlSeconds;
          database
            .prepare(
              `UPDATE runtime_hook_invocations
               SET state = 'processing', claim_id = ?, claim_expires_at = ?,
                   updated_at = ?
               WHERE invocation_id = ? AND state = 'completed'`,
            )
            .run(claimId, claimExpiresAt, utcTimestamp(now), envelope.invocation_id);
          return {
            kind: "claimed",
            claim_id: claimId,
            claim_expires_at: claimExpiresAt,
            reclaimed: true,
            ...(attention === undefined ? {} : {previous_attention: attention}),
          };
        }
        if (
          existing.claim_expires_at !== null
          && existing.claim_expires_at > seconds
        ) {
          return {kind: "in_progress", claim_expires_at: existing.claim_expires_at};
        }
        const claimId = nonEmpty(makeClaimId(), "claim_id");
        const claimExpiresAt = seconds + claimTtlSeconds;
        const attention = previousAttention(existing, seconds);
        database
          .prepare(
            `UPDATE runtime_hook_invocations
             SET claim_id = ?, claim_expires_at = ?, updated_at = ?
             WHERE invocation_id = ?`,
          )
          .run(claimId, claimExpiresAt, utcTimestamp(now), envelope.invocation_id);
        return {
          kind: "claimed",
          claim_id: claimId,
          claim_expires_at: claimExpiresAt,
          reclaimed: true,
          ...(attention === undefined ? {} : {previous_attention: attention}),
        };
      }

      const claimId = nonEmpty(makeClaimId(), "claim_id");
      const claimExpiresAt = seconds + claimTtlSeconds;
      const timestamp = utcTimestamp(now);
      deleteAttentionReplay.run(envelope.invocation_id);
      database
        .prepare(
          `INSERT INTO runtime_hook_invocations(
             invocation_id, envelope_digest, runtime, session_id, event, state,
             claim_id, claim_expires_at, result_json, created_at, updated_at
           ) VALUES(?, ?, ?, ?, ?, 'processing', ?, ?, NULL, ?, ?)`,
        )
        .run(
          envelope.invocation_id,
          digest,
          envelope.runtime,
          envelope.session_id,
          envelope.event,
          claimId,
          claimExpiresAt,
          timestamp,
          timestamp,
        );
      return {
        kind: "claimed",
        claim_id: claimId,
        claim_expires_at: claimExpiresAt,
        reclaimed: false,
      };
    },
  );

  const completeInvocationTransaction = database.transaction(
    (
      invocationId: string,
      claimId: string,
      rawResult: RuntimeHookResult,
      options: CompleteRuntimeHookInvocationOptions = {},
    ): void => {
      const result = parseRuntimeHookResult(rawResult);
      const notificationCount = options.nextTurnNotificationCount;
      if (
        notificationCount !== undefined
        && (!Number.isSafeInteger(notificationCount) || notificationCount < 0)
      ) {
        throw new CommonsError("runtime-hook attention count is invalid", {
          code: "runtime_hook_result_invalid",
        });
      }
      if (result.invocation_id !== invocationId) {
        throw new CommonsError("runtime-hook result invocation id does not match", {
          code: "runtime_hook_result_invalid",
        });
      }
      const existing = database
        .prepare("SELECT * FROM runtime_hook_invocations WHERE invocation_id = ?")
        .get(invocationId) as RuntimeInvocationRow | undefined;
      if (
        !existing
        || existing.state !== "processing"
        || existing.claim_id !== claimId
      ) {
        throw new CommonsError("runtime-hook claim no longer owns this invocation", {
          code: "runtime_hook_claim_lost",
          details: {invocation_id: invocationId},
        });
      }
      const serialized = canonicalJson(result);
      const timestamp = utcTimestamp(now);
      const seconds = nowSeconds();
      if (!Number.isFinite(seconds)) {
        throw new CommonsError("runtime hook clock returned an invalid value", {
          code: "invalid_clock",
        });
      }
      database
        .prepare(
          `UPDATE runtime_hook_invocations
           SET state = 'completed', claim_id = NULL, claim_expires_at = NULL,
               result_json = ?, updated_at = ?
           WHERE invocation_id = ?`,
        )
        .run(serialized, timestamp, invocationId);
      if (notificationCount === undefined) {
        deleteAttentionReplay.run(invocationId);
      } else {
        database
          .prepare(
            `INSERT INTO runtime_hook_attention_replays(
               invocation_id, notification_count, result_digest, replay_until, updated_at
             ) VALUES(?, ?, ?, ?, ?)
             ON CONFLICT(invocation_id) DO UPDATE SET
               notification_count = excluded.notification_count,
               result_digest = excluded.result_digest,
               replay_until = excluded.replay_until,
               updated_at = excluded.updated_at`,
          )
          .run(
            invocationId,
            notificationCount,
            digestResultJson(serialized),
            seconds + attentionReplaySeconds,
            timestamp,
          );
      }
    },
  );

  const renewInvocationClaimTransaction = database.transaction(
    (invocationId: string, claimId: string): number => {
      const seconds = nowSeconds();
      if (!Number.isFinite(seconds)) {
        throw new CommonsError("runtime hook clock returned an invalid value", {
          code: "invalid_clock",
        });
      }
      const claimExpiresAt = seconds + claimTtlSeconds;
      const result = database
        .prepare(
          `UPDATE runtime_hook_invocations
           SET claim_expires_at = ?, updated_at = ?
           WHERE invocation_id = ? AND state = 'processing' AND claim_id = ?
             AND claim_expires_at > ?`,
        )
        .run(claimExpiresAt, utcTimestamp(now), invocationId, claimId, seconds);
      if (result.changes !== 1) {
        throw new CommonsError("runtime-hook claim no longer owns this invocation", {
          code: "runtime_hook_claim_lost",
          details: {invocation_id: invocationId},
        });
      }
      return claimExpiresAt;
    },
  );

  const abandonInvocationTransaction = database.transaction(
    (invocationId: string, claimId: string): void => {
      const existing = database
        .prepare("SELECT * FROM runtime_hook_invocations WHERE invocation_id = ?")
        .get(invocationId) as RuntimeInvocationRow | undefined;
      if (!existing || existing.state !== "processing" || existing.claim_id !== claimId) {
        throw new CommonsError("runtime-hook claim no longer owns this invocation", {
          code: "runtime_hook_claim_lost",
          details: {invocation_id: invocationId},
        });
      }
      if (existing.result_json !== null) {
        database
          .prepare(
            `UPDATE runtime_hook_invocations
             SET state = 'completed', claim_id = NULL, claim_expires_at = NULL,
                 updated_at = ?
             WHERE invocation_id = ? AND state = 'processing' AND claim_id = ?`,
          )
          .run(utcTimestamp(now), invocationId, claimId);
        return;
      }
      deleteAttentionReplay.run(invocationId);
      database
        .prepare(
          `DELETE FROM runtime_hook_invocations
           WHERE invocation_id = ? AND state = 'processing' AND claim_id = ?`,
        )
        .run(invocationId, claimId);
    },
  );

  return {
    path,
    schemaVersion: () => schemaVersion,
    reserveSession: (input) => {
      const result = reserveSessionTransaction.immediate(input);
      protectDatabaseFiles();
      return result;
    },
    saveSessionIdentity: (input) => {
      const result = saveSessionIdentityTransaction.immediate(input);
      protectDatabaseFiles();
      return result;
    },
    sessionLifecycleState: (input) => sessionRow(input).lifecycle_state,
    assertSessionActive: (input) => {
      activeSession(input);
    },
    resumeSession: (input) => {
      const result = resumeSessionTransaction.immediate(input);
      protectDatabaseFiles();
      return result;
    },
    beginSessionCleanup: (input) => {
      const result = beginSessionCleanupTransaction.immediate(input);
      protectDatabaseFiles();
      return result;
    },
    completeSessionCleanup: (input) => {
      const result = completeSessionCleanupTransaction.immediate(input);
      protectDatabaseFiles();
      return result;
    },
    saveSessionLease: (input) => {
      const result = saveSessionLeaseTransaction.immediate(input);
      protectDatabaseFiles();
      return result;
    },
    listSessionLeases: (input) => {
      const session = sessionRow(input);
      return database
        .prepare(
          `SELECT * FROM runtime_session_leases
           WHERE runtime = ? AND session_id = ? AND workspace = ?
           ORDER BY resource_id`,
        )
        .all(session.runtime, session.session_id, session.workspace) as RuntimeSessionLeaseRow[];
    },
    deleteSessionLease: (input) => {
      const result = deleteSessionLeaseTransaction.immediate(input);
      protectDatabaseFiles();
      return result;
    },
    beginInvocation: (envelope) => {
      const result = beginInvocationTransaction.immediate(envelope);
      protectDatabaseFiles();
      return result;
    },
    renewInvocationClaim: (invocationId, claimId) => {
      const result = renewInvocationClaimTransaction.immediate(invocationId, claimId);
      protectDatabaseFiles();
      return result;
    },
    completeInvocation: (invocationId, claimId, result, options) => {
      completeInvocationTransaction.immediate(invocationId, claimId, result, options);
      protectDatabaseFiles();
    },
    abandonInvocation: (invocationId, claimId) => {
      abandonInvocationTransaction.immediate(invocationId, claimId);
      protectDatabaseFiles();
    },
    close: () => database.close(),
  };
}
