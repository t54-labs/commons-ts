import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAuditEvent, LocalTaskRecord} from "./local-store.js";

export interface LocalTaskCreateInput {
  title: string;
  ownerAgentId?: string | null;
}

export interface LocalTaskUpdateInput {
  status?: string | null;
  summary?: string | null;
  ownerAgentId?: string | null;
}

export interface LocalTaskMutation {
  task: LocalTaskRecord;
  audit: LocalAuditEvent;
}

export interface LocalTaskOperations {
  createTask(input: LocalTaskCreateInput): LocalTaskMutation;
  updateTask(taskId: string, input?: LocalTaskUpdateInput): LocalTaskMutation;
  listTasks(): LocalTaskRecord[];
  getTask(taskId: string): LocalTaskRecord;
}

export interface CreateLocalTaskOperationsOptions {
  database: Database.Database;
  now(): string;
  makeId(prefix: CommonsIdPrefix): string;
  appendAudit(
    eventType: string,
    payload: Record<string, unknown>,
    createdAt: string,
    actorAgentId: string | null,
    taskId?: string | null,
    resourceId?: string | null,
  ): LocalAuditEvent;
}

function taskRecord(value: unknown): LocalTaskRecord {
  return {...(value as LocalTaskRecord)};
}

export function createLocalTaskOperations(
  options: CreateLocalTaskOperationsOptions,
): LocalTaskOperations {
  function requireTask(taskId: string): LocalTaskRecord {
    const task = options.database
      .prepare("SELECT * FROM tasks WHERE task_id = ?")
      .get(taskId) as LocalTaskRecord | undefined;
    if (!task) throw new CommonsError(`unknown task: ${taskId}`);
    return taskRecord(task);
  }

  const createTask = options.database.transaction((input: LocalTaskCreateInput) => {
    const taskId = options.makeId("task");
    const timestamp = options.now();
    const ownerAgentId = input.ownerAgentId ?? null;
    options.database
      .prepare(
        `INSERT INTO tasks(
          task_id, title, status, owner_agent_id, summary, created_at, updated_at
        ) VALUES(?, ?, 'created', ?, NULL, ?, ?)`,
      )
      .run(taskId, input.title, ownerAgentId, timestamp, timestamp);
    const audit = options.appendAudit(
      "task.created",
      {task_id: taskId, title: input.title},
      timestamp,
      ownerAgentId,
      taskId,
    );
    return {task: requireTask(taskId), audit};
  });

  const updateTask = options.database.transaction(
    (taskId: string, input: LocalTaskUpdateInput = {}) => {
      requireTask(taskId);
      const timestamp = options.now();
      const status = input.status ?? null;
      const summary = input.summary ?? null;
      const ownerAgentId = input.ownerAgentId ?? null;
      options.database
        .prepare(
          `UPDATE tasks
           SET status = COALESCE(?, status),
               summary = COALESCE(?, summary),
               owner_agent_id = COALESCE(?, owner_agent_id),
               updated_at = ?
           WHERE task_id = ?`,
        )
        .run(status, summary, ownerAgentId, timestamp, taskId);
      const audit = options.appendAudit(
        "task.updated",
        {task_id: taskId, status, summary},
        timestamp,
        ownerAgentId,
        taskId,
      );
      return {task: requireTask(taskId), audit};
    },
  );

  return {
    createTask: (input) => createTask.immediate(input),
    updateTask: (taskId, input = {}) => updateTask.immediate(taskId, input),
    listTasks: () =>
      options.database
        .prepare("SELECT * FROM tasks ORDER BY updated_at DESC")
        .all()
        .map(taskRecord),
    getTask: requireTask,
  };
}
