import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join} from "node:path";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {canonicalJson, prettyJson} from "../core/index.js";

const BOARD_SUBDIRECTORIES = ["agents", "tasks", "plans", "messages", "inbox", "leases", "audit"];

export interface FilesystemBoardOptions {
  paths: CommonsPaths;
  processId?: number;
}

export interface FilesystemBoard {
  path(): string;
  publishAgent(agent: Record<string, unknown>): void;
  publishTask(task: Record<string, unknown>): void;
  publishPlan(plan: Record<string, unknown>): void;
  publishMessage(message: Record<string, unknown>): void;
  publishLease(lease: Record<string, unknown>): void;
  publishStatus(status: Record<string, unknown>): void;
  publishAuditEvent(event: Record<string, unknown>): void;
}

function privateDirectory(path: string): void {
  mkdirSync(path, {mode: 0o700, recursive: true});
  try {
    chmodSync(path, 0o700);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
}

function requiredId(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`Board payload requires ${key}`);
  }
  return value;
}

export function createFilesystemBoard(options: FilesystemBoardOptions): FilesystemBoard {
  const processId = options.processId ?? process.pid;

  function ensureBoard(): string {
    ensureBaseDirectories(options.paths);
    privateDirectory(options.paths.board);
    for (const name of BOARD_SUBDIRECTORIES) privateDirectory(join(options.paths.board, name));
    return options.paths.board;
  }

  function writeAtomic(path: string, payload: unknown): void {
    privateDirectory(dirname(path));
    const temporary = join(dirname(path), `.${basename(path)}.${processId}.tmp`);
    try {
      writeFileSync(temporary, `${prettyJson(payload)}\n`, {encoding: "utf8", mode: 0o600});
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, {force: true});
    }
  }

  function publish(kind: string, itemId: string, payload: Record<string, unknown>): void {
    writeAtomic(join(ensureBoard(), kind, `${itemId}.json`), payload);
  }

  return {
    path: ensureBoard,
    publishAgent: (agent) => publish("agents", requiredId(agent, "agent_id"), agent),
    publishTask: (task) => publish("tasks", requiredId(task, "task_id"), task),
    publishPlan: (plan) => publish("plans", requiredId(plan, "plan_id"), plan),
    publishMessage: (message) => {
      const root = ensureBoard();
      const messageId = requiredId(message, "message_id");
      publish("messages", messageId, message);
      const recipient =
        typeof message["recipient_agent_id"] === "string" && message["recipient_agent_id"]
          ? message["recipient_agent_id"]
          : "broadcast";
      writeAtomic(join(root, "inbox", recipient, `${messageId}.json`), message);
    },
    publishLease: (lease) => publish("leases", requiredId(lease, "lease_id"), lease),
    publishStatus: (status) => writeAtomic(join(ensureBoard(), "status.json"), status),
    publishAuditEvent: (event) => {
      const path = join(ensureBoard(), "audit", "events.jsonl");
      appendFileSync(path, `${canonicalJson(event)}\n`, {encoding: "utf8", mode: 0o600});
    },
  };
}
