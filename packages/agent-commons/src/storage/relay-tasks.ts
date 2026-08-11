import type Database from "better-sqlite3";
import {RELAY_TASK_STATUSES, RelayDenied, RelayError} from "../contracts/index.js";
import type {
  RelayTaskListOptions,
  RelayTaskOwner,
  RelayTaskPayload,
  RelayTaskRecord,
  RelayTaskStatus,
} from "../contracts/index.js";
import {utcTimestamp} from "../core/index.js";
import type {CommonsIdPrefix, DateFactory} from "../core/index.js";
import {relayPresence} from "./relay-presence.js";

export interface RelayTaskOperations {
  createTask(payload: RelayTaskPayload): RelayTaskRecord;
  updateTask(taskId: string, payload: RelayTaskPayload): RelayTaskRecord;
  listTasks(projectId: string, options?: RelayTaskListOptions): RelayTaskRecord[];
  getTask(projectId: string, taskId: string): RelayTaskRecord;
}

export interface CreateRelayTaskOperationsOptions {
  database: Database.Database;
  now: DateFactory;
  makeId: (prefix: CommonsIdPrefix) => string;
  resolveProjectId(projectId: string): string;
  appendAudit(
    eventType: string,
    payload: Record<string, unknown>,
    createdAt: string,
    projectId: string,
    actorAgentId: string | null,
  ): void;
}

interface TaskRow {
  task_id: string;
  project_id: string;
  title: string;
  summary: string | null;
  owner_agent_id: string | null;
  status: RelayTaskStatus;
  current_step: string | null;
  next_step: string | null;
  blocked_reason: string | null;
  progress_percent: number | null;
  version: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface OwnerRow {
  agent_id: string;
  handle: string | null;
  contact_code: string | null;
  runtime: string;
  status: string;
  heartbeat_at: string;
}

const TERMINAL_TASK_STATUSES = new Set<RelayTaskStatus>([
  "cancelled",
  "completed",
  "failed",
]);

function required(payload: RelayTaskPayload, key: string): string {
  const value = payload[key];
  if (value === null || value === undefined || value === "") {
    throw new RelayError(`missing required field: ${key}`);
  }
  return String(value);
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function taskStatus(value: unknown): RelayTaskStatus {
  const status = String(value ? value : "created");
  if (!RELAY_TASK_STATUSES.includes(status as RelayTaskStatus)) {
    throw new RelayError(`invalid task status: ${status}`, {
      code: "invalid_task_status",
      details: {allowed: [...RELAY_TASK_STATUSES].toSorted()},
    });
  }
  return status as RelayTaskStatus;
}

function ownerAgentId(value: unknown): string | null {
  return value ? String(value).trim() || null : null;
}

function integerValue(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^[+-]?\d+$/u.test(value.trim())) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function progressPercent(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const progress = integerValue(value);
  if (progress === null) {
    throw new RelayError("progress_percent must be an integer", {
      code: "invalid_task_progress",
    });
  }
  if (progress < 0 || progress > 100) {
    throw new RelayError("progress_percent must be between 0 and 100", {
      code: "invalid_task_progress",
    });
  }
  return progress;
}

function blockedByValues(payload: RelayTaskPayload): string[] {
  const value = payload["blocked_by"];
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new RelayError("blocked_by must be an array", {
      code: "invalid_task_dependencies",
    });
  }
  return [...new Set(value.filter(Boolean).map((item) => String(item)))];
}

export function createRelayTaskOperations(
  options: CreateRelayTaskOperationsOptions,
): RelayTaskOperations {
  const {database, makeId, now} = options;

  function assertProjectAgent(projectId: string, agentId: string | null): void {
    if (!agentId) return;
    const exists = database
      .prepare("SELECT 1 FROM agents WHERE project_id = ? AND agent_id = ?")
      .pluck()
      .get(projectId, agentId);
    if (!exists) {
      throw new RelayError(`unknown agent: ${agentId}`, {code: "agent_not_found"});
    }
  }

  function replaceDependencies(
    projectId: string,
    taskId: string,
    dependencies: readonly string[],
  ): void {
    if (dependencies.includes(taskId)) {
      throw new RelayError("a task cannot block itself", {code: "task_dependency_cycle"});
    }
    for (const dependencyId of dependencies) {
      const exists = database
        .prepare("SELECT 1 FROM tasks WHERE project_id = ? AND task_id = ?")
        .pluck()
        .get(projectId, dependencyId);
      if (!exists) {
        throw new RelayError(`unknown blocking task: ${dependencyId}`, {
          code: "task_not_found",
        });
      }
      const createsCycle = database
        .prepare(
          `WITH RECURSIVE blockers(task_id) AS (
             SELECT blocked_by_task_id
             FROM task_dependencies
             WHERE project_id = ? AND task_id = ?
             UNION
             SELECT dependency.blocked_by_task_id
             FROM task_dependencies AS dependency
             JOIN blockers ON dependency.task_id = blockers.task_id
             WHERE dependency.project_id = ?
           )
           SELECT 1 FROM blockers WHERE task_id = ? LIMIT 1`,
        )
        .pluck()
        .get(projectId, dependencyId, projectId, taskId);
      if (createsCycle) {
        throw new RelayError("task dependency would create a cycle", {
          code: "task_dependency_cycle",
          details: {task_id: taskId, blocked_by_task_id: dependencyId},
        });
      }
    }
    database
      .prepare("DELETE FROM task_dependencies WHERE project_id = ? AND task_id = ?")
      .run(projectId, taskId);
    const insert = database.prepare(
      `INSERT INTO task_dependencies(project_id, task_id, blocked_by_task_id, created_at)
       VALUES(?, ?, ?, ?)`,
    );
    for (const dependencyId of dependencies) {
      insert.run(projectId, taskId, dependencyId, utcTimestamp(now));
    }
  }

  function taskRecords(rows: readonly TaskRow[]): RelayTaskRecord[] {
    if (rows.length === 0) return [];
    const projectId = rows[0]?.project_id ?? "";
    if (rows.some((row) => row.project_id !== projectId)) {
      throw new RelayError("task rows must belong to one project", {code: "project_mismatch"});
    }
    const ownerIds = new Set(
      rows.map((row) => row.owner_agent_id).filter((value): value is string => Boolean(value)),
    );
    const owners = new Map<string, RelayTaskOwner>();
    if (ownerIds.size > 0) {
      const ownerRows = database
        .prepare(
          `SELECT agent_id, handle, contact_code, runtime, status, heartbeat_at
           FROM agents WHERE project_id = ?`,
        )
        .all(projectId) as OwnerRow[];
      for (const owner of ownerRows) {
        if (!ownerIds.has(owner.agent_id)) continue;
        owners.set(owner.agent_id, {
          ...owner,
          ...relayPresence(owner.status, owner.heartbeat_at, now),
        });
      }
    }
    const taskIds = new Set(rows.map((row) => row.task_id));
    const dependencies = new Map(rows.map((row) => [row.task_id, [] as string[]]));
    const dependencyRows = database
      .prepare(
        `SELECT task_id, blocked_by_task_id FROM task_dependencies
         WHERE project_id = ? ORDER BY task_id, blocked_by_task_id`,
      )
      .all(projectId) as Array<{task_id: string; blocked_by_task_id: string}>;
    for (const dependency of dependencyRows) {
      if (taskIds.has(dependency.task_id)) {
        dependencies.get(dependency.task_id)?.push(dependency.blocked_by_task_id);
      }
    }
    return rows.map((row) => ({
      ...row,
      owner: row.owner_agent_id ? (owners.get(row.owner_agent_id) ?? null) : null,
      blocked_by: dependencies.get(row.task_id) ?? [],
    }));
  }

  function getTask(projectId: string, taskId: string): RelayTaskRecord {
    const row = database
      .prepare("SELECT * FROM tasks WHERE project_id = ? AND task_id = ?")
      .get(projectId, taskId) as TaskRow | undefined;
    if (!row) throw new RelayError(`unknown task: ${taskId}`, {code: "task_not_found"});
    return taskRecords([row])[0]!;
  }

  const createTask = database.transaction((payload: RelayTaskPayload): RelayTaskRecord => {
    const projectId = options.resolveProjectId(required(payload, "project_id"));
    const title = required(payload, "title").trim();
    const ownerId = ownerAgentId(payload["owner_agent_id"]);
    const status = taskStatus(payload["status"]);
    const progress = progressPercent(payload["progress_percent"]);
    const taskId = payload["task_id"] ? String(payload["task_id"]) : makeId("task");
    const timestamp = utcTimestamp(now);
    const dependencies = blockedByValues(payload);
    assertProjectAgent(projectId, ownerId);
    database
      .prepare(
        `INSERT INTO tasks(
          task_id, project_id, title, summary, owner_agent_id, status,
          current_step, next_step, blocked_reason, progress_percent,
          version, created_at, updated_at, completed_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        taskId,
        projectId,
        title,
        nullableText(payload["summary"]),
        ownerId,
        status,
        nullableText(payload["current_step"]),
        nullableText(payload["next_step"]),
        nullableText(payload["blocked_reason"]),
        progress,
        timestamp,
        timestamp,
        TERMINAL_TASK_STATUSES.has(status) ? timestamp : null,
      );
    replaceDependencies(projectId, taskId, dependencies);
    if (ownerId) {
      const terminal = TERMINAL_TASK_STATUSES.has(status);
      database
        .prepare(
          "UPDATE agents SET task_id = ?, status = ?, heartbeat_at = ? WHERE project_id = ? AND agent_id = ?",
        )
        .run(
          terminal ? null : taskId,
          terminal || status === "blocked" || status === "needs_human" ? "idle" : "busy",
          timestamp,
          projectId,
          ownerId,
        );
    }
    options.appendAudit(
      "task.created",
      {task_id: taskId, title, status, progress_percent: progress},
      timestamp,
      projectId,
      ownerId,
    );
    return getTask(projectId, taskId);
  });

  const updateTask = database.transaction(
    (taskId: string, payload: RelayTaskPayload): RelayTaskRecord => {
      const projectId = options.resolveProjectId(required(payload, "project_id"));
      const current = database
        .prepare("SELECT * FROM tasks WHERE project_id = ? AND task_id = ?")
        .get(projectId, taskId) as TaskRow | undefined;
      if (!current) throw new RelayError(`unknown task: ${taskId}`, {code: "task_not_found"});
      const editable = [
        "title",
        "summary",
        "owner_agent_id",
        "status",
        "current_step",
        "next_step",
        "blocked_reason",
        "progress_percent",
      ] as const;
      const updates: Record<string, unknown> = {};
      for (const key of editable) {
        if (Object.hasOwn(payload, key)) updates[key] = payload[key];
      }
      const dependenciesSupplied = Object.hasOwn(payload, "blocked_by");
      if (Object.keys(updates).length === 0 && !dependenciesSupplied) {
        throw new RelayError("task update has no fields", {code: "empty_task_update"});
      }
      const expectedVersion = integerValue(payload["expected_version"]);
      if (
        payload["expected_version"] !== null &&
        payload["expected_version"] !== undefined &&
        payload["expected_version"] !== "" &&
        expectedVersion === null
      ) {
        throw new RelayError("expected_version must be an integer", {
          code: "invalid_task_version",
        });
      }
      if (expectedVersion !== null && expectedVersion !== current.version) {
        throw new RelayDenied(
          "task version conflict",
          {task_id: taskId, expected_version: expectedVersion, actual_version: current.version},
          "task_version_conflict",
        );
      }
      if (Object.hasOwn(updates, "status")) updates["status"] = taskStatus(updates["status"]);
      if (Object.hasOwn(updates, "progress_percent")) {
        updates["progress_percent"] = progressPercent(updates["progress_percent"]);
      }
      if (Object.hasOwn(updates, "owner_agent_id")) {
        updates["owner_agent_id"] = ownerAgentId(updates["owner_agent_id"]);
        assertProjectAgent(projectId, updates["owner_agent_id"] as string | null);
      }
      for (const key of ["title", "summary", "current_step", "next_step", "blocked_reason"] as const) {
        if (Object.hasOwn(updates, key)) updates[key] = nullableText(updates[key]);
      }
      const timestamp = utcTimestamp(now);
      updates["updated_at"] = timestamp;
      updates["version"] = current.version + 1;
      const nextStatus = (updates["status"] ?? current.status) as RelayTaskStatus;
      if (TERMINAL_TASK_STATUSES.has(nextStatus)) updates["completed_at"] = timestamp;
      else if (current.completed_at) updates["completed_at"] = null;
      const entries = Object.entries(updates);
      database
        .prepare(
          `UPDATE tasks SET ${entries.map(([key]) => `${key} = ?`).join(", ")}
           WHERE project_id = ? AND task_id = ?`,
        )
        .run(...entries.map(([, value]) => value), projectId, taskId);
      if (dependenciesSupplied) {
        replaceDependencies(projectId, taskId, blockedByValues(payload));
      }
      const updated = database
        .prepare("SELECT * FROM tasks WHERE project_id = ? AND task_id = ?")
        .get(projectId, taskId) as TaskRow;
      if (
        current.owner_agent_id &&
        current.owner_agent_id !== updated.owner_agent_id
      ) {
        database
          .prepare(
            `UPDATE agents SET task_id = NULL, status = 'idle', heartbeat_at = ?
             WHERE project_id = ? AND agent_id = ? AND task_id = ?`,
          )
          .run(timestamp, projectId, current.owner_agent_id, taskId);
      }
      if (updated.owner_agent_id) {
        const terminal = TERMINAL_TASK_STATUSES.has(nextStatus);
        database
          .prepare(
            "UPDATE agents SET task_id = ?, status = ?, heartbeat_at = ? WHERE project_id = ? AND agent_id = ?",
          )
          .run(
            terminal ? null : taskId,
            terminal || nextStatus === "blocked" || nextStatus === "needs_human" ? "idle" : "busy",
            timestamp,
            projectId,
            updated.owner_agent_id,
          );
      }
      options.appendAudit(
        "task.updated",
        {
          task_id: taskId,
          changed_fields: Object.keys(updates).toSorted(),
          status: nextStatus,
          version: updates["version"],
        },
        timestamp,
        projectId,
        updated.owner_agent_id,
      );
      return getTask(projectId, taskId);
    },
  );

  return {
    createTask: (payload) => createTask.immediate(payload),
    updateTask: (taskId, payload) => updateTask.immediate(taskId, payload),
    listTasks: (projectId, listOptions = {}) => {
      projectId = options.resolveProjectId(projectId);
      const conditions = ["project_id = ?"];
      const parameters: unknown[] = [projectId];
      if (listOptions.status) {
        conditions.push("status = ?");
        parameters.push(taskStatus(listOptions.status));
      }
      if (listOptions.ownerAgentId) {
        conditions.push("owner_agent_id = ?");
        parameters.push(listOptions.ownerAgentId);
      }
      const rawLimit = listOptions.limit ?? 100;
      if (!Number.isFinite(rawLimit)) {
        throw new RelayError("invalid task limit", {code: "invalid_limit"});
      }
      const limit = Math.max(1, Math.min(Math.trunc(rawLimit), 500));
      parameters.push(limit);
      const rows = database
        .prepare(
          `SELECT * FROM tasks WHERE ${conditions.join(" AND ")}
           ORDER BY CASE WHEN status IN ('completed', 'cancelled', 'failed') THEN 1 ELSE 0 END,
                    updated_at DESC
           LIMIT ?`,
        )
        .all(...parameters) as TaskRow[];
      return taskRecords(rows);
    },
    getTask: (projectId, taskId) => getTask(options.resolveProjectId(projectId), taskId),
  };
}
