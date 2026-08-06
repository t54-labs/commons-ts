import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join} from "node:path";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {canonicalJson, prettyJson} from "../core/index.js";

export const BOARD_SUBDIRECTORIES = [
  "agents",
  "tasks",
  "plans",
  "messages",
  "inbox",
  "leases",
  "audit",
] as const;

export interface FilesystemBoardSnapshot {
  agents: readonly Record<string, unknown>[];
  tasks: readonly Record<string, unknown>[];
  plans: readonly Record<string, unknown>[];
  messages: readonly Record<string, unknown>[];
  leases: readonly Record<string, unknown>[];
  auditEvents: readonly Record<string, unknown>[];
  status: object;
}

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
  synchronize(snapshot: FilesystemBoardSnapshot): void;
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
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    throw new TypeError(`Board payload has unsafe ${key}`);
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

  function writeTextAtomic(path: string, value: string): void {
    privateDirectory(dirname(path));
    const temporary = join(dirname(path), `.${basename(path)}.${processId}.tmp`);
    try {
      writeFileSync(temporary, value, {encoding: "utf8", mode: 0o600});
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, {force: true});
    }
  }

  function writeAtomic(path: string, payload: unknown): void {
    writeTextAtomic(path, `${prettyJson(payload)}\n`);
  }

  function publish(kind: string, itemId: string, payload: Record<string, unknown>): void {
    writeAtomic(join(ensureBoard(), kind, `${itemId}.json`), payload);
  }

  function synchronizeItems(
    kind: string,
    idKey: string,
    items: readonly Record<string, unknown>[],
  ): void {
    const directory = join(ensureBoard(), kind);
    const expected = new Set(items.map((item) => `${requiredId(item, idKey)}.json`));
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      if (entry.isFile() && entry.name.endsWith(".json") && !expected.has(entry.name)) {
        rmSync(join(directory, entry.name));
      }
    }
    for (const item of items) publish(kind, requiredId(item, idKey), item);
  }

  function messageRecipient(message: Record<string, unknown>): string {
    const recipient = message["recipient_agent_id"];
    if (recipient === null || recipient === undefined || recipient === "") return "broadcast";
    return requiredId({recipient}, "recipient");
  }

  function synchronizeInbox(messages: readonly Record<string, unknown>[]): void {
    const root = join(ensureBoard(), "inbox");
    const expected = new Map<string, Set<string>>();
    for (const message of messages) {
      const recipient = messageRecipient(message);
      const names = expected.get(recipient) ?? new Set<string>();
      names.add(`${requiredId(message, "message_id")}.json`);
      expected.set(recipient, names);
    }
    for (const recipientEntry of readdirSync(root, {withFileTypes: true})) {
      if (!recipientEntry.isDirectory()) continue;
      const directory = join(root, recipientEntry.name);
      const recipientExpected = expected.get(recipientEntry.name) ?? new Set<string>();
      for (const entry of readdirSync(directory, {withFileTypes: true})) {
        if (entry.isFile() && entry.name.endsWith(".json") && !recipientExpected.has(entry.name)) {
          rmSync(join(directory, entry.name));
        }
      }
    }
    for (const message of messages) {
      const messageId = requiredId(message, "message_id");
      writeAtomic(join(root, messageRecipient(message), `${messageId}.json`), message);
    }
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
      const recipient = messageRecipient(message);
      writeAtomic(join(root, "inbox", recipient, `${messageId}.json`), message);
    },
    publishLease: (lease) => publish("leases", requiredId(lease, "lease_id"), lease),
    publishStatus: (status) => writeAtomic(join(ensureBoard(), "status.json"), status),
    publishAuditEvent: (event) => {
      const path = join(ensureBoard(), "audit", "events.jsonl");
      appendFileSync(path, `${canonicalJson(event)}\n`, {encoding: "utf8", mode: 0o600});
    },
    synchronize: (snapshot) => {
      const root = ensureBoard();
      synchronizeItems("agents", "agent_id", snapshot.agents);
      synchronizeItems("tasks", "task_id", snapshot.tasks);
      synchronizeItems("plans", "plan_id", snapshot.plans);
      synchronizeItems("messages", "message_id", snapshot.messages);
      synchronizeInbox(snapshot.messages);
      synchronizeItems("leases", "lease_id", snapshot.leases);
      const auditText = snapshot.auditEvents.map((event) => canonicalJson(event)).join("\n");
      writeTextAtomic(
        join(root, "audit", "events.jsonl"),
        auditText.length > 0 ? `${auditText}\n` : "",
      );
      writeAtomic(join(root, "status.json"), snapshot.status);
    },
  };
}
