import {createHash} from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {prettyJson, utcTimestamp} from "../core/index.js";
import type {DateFactory} from "../core/index.js";
import {isPermissionError} from "./filesystem.js";
import type {CommonsPaths} from "./paths.js";
import {ensureBaseDirectories} from "./paths.js";

interface EventCursorEntry {
  remote: string;
  project: string;
  subscriber: string;
  event_id: number;
  updated_at: string;
}

interface EventCursorConfiguration {
  version: 1;
  cursors: Record<string, EventCursorEntry>;
}

interface FileLockMetadata {
  pid: number;
  created_at: string;
}

const CONFIGURATION_LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_INTERVAL_MS = 10;
const MALFORMED_LOCK_GRACE_MS = 30_000;
const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

export interface EventCursorSaveResult {
  ok: true;
  remote: string;
  project: string;
  subscriber: string;
  event_id: number;
  previous_event_id: number;
  updated_at: string;
}

export interface EventCursorStoreOptions {
  paths: CommonsPaths;
  now?: DateFactory;
  processId?: number;
}

export interface EventCursorStore {
  get(remote: string, project: string, subscriber: string): number;
  save(remote: string, project: string, subscriber: string, eventId: number): EventCursorSaveResult;
  acquireSubscriber(remote: string, project: string, subscriber: string): () => void;
  acquireSubscriptionMutation(remote: string, project: string, subscriber: string): () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidConfiguration(path: string, cause?: unknown): CommonsError {
  return new CommonsError(`invalid event cursor config: ${path}`, {
    code: "invalid_event_cursor_config",
    remediation: "Move the damaged cursor file aside and let Commons reconcile from event 0.",
    ...(cause === undefined ? {} : {cause}),
  });
}

function cursorKey(remote: string, project: string, subscriber: string): string {
  for (const [field, value] of [
    ["remote", remote],
    ["project", project],
    ["subscriber", subscriber],
  ] as const) {
    if (!value.trim()) {
      throw new CommonsError(`event cursor ${field} is required`, {
        code: "event_cursor_scope_required",
      });
    }
  }
  return Buffer.from(JSON.stringify([remote, project, subscriber]), "utf8").toString("base64url");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !hasErrorCode(error, "ESRCH");
  }
}

function removeStaleLock(path: string): boolean {
  let modifiedAt: number;
  try {
    modifiedAt = statSync(path).mtimeMs;
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return true;
    throw error;
  }
  let metadata: FileLockMetadata | null = null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      isRecord(value) &&
      Number.isSafeInteger(value["pid"]) &&
      Number(value["pid"]) > 0 &&
      typeof value["created_at"] === "string"
    ) {
      metadata = {pid: Number(value["pid"]), created_at: value["created_at"]};
    }
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return true;
  }
  if (metadata ? processIsAlive(metadata.pid) : Date.now() - modifiedAt < MALFORMED_LOCK_GRACE_MS) {
    return false;
  }
  try {
    rmSync(path, {force: true});
    return true;
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return true;
    throw error;
  }
}

function acquireFileLock(
  path: string,
  options: {timeoutMs: number; busyCode: string; busyMessage: string},
): () => void {
  const deadline = Date.now() + options.timeoutMs;
  while (true) {
    let descriptor: number | undefined;
    let created = false;
    try {
      descriptor = openSync(path, "wx", 0o600);
      created = true;
      writeFileSync(
        descriptor,
        `${prettyJson({pid: process.pid, created_at: new Date().toISOString()})}\n`,
        "utf8",
      );
      closeSync(descriptor);
      descriptor = undefined;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(path, {force: true});
      };
    } catch (error: unknown) {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor);
        } catch {
          // Preserve the original lock acquisition error.
        }
      }
      if (created) rmSync(path, {force: true});
      if (!hasErrorCode(error, "EEXIST")) throw error;
      if (removeStaleLock(path)) continue;
      if (Date.now() >= deadline) {
        throw new CommonsError(options.busyMessage, {code: options.busyCode});
      }
      Atomics.wait(
        lockWaitBuffer,
        0,
        0,
        Math.min(LOCK_RETRY_INTERVAL_MS, Math.max(1, deadline - Date.now())),
      );
    }
  }
}

function parseEntry(value: unknown, path: string): EventCursorEntry {
  if (
    !isRecord(value) ||
    typeof value["remote"] !== "string" ||
    typeof value["project"] !== "string" ||
    typeof value["subscriber"] !== "string" ||
    !Number.isSafeInteger(value["event_id"]) ||
    Number(value["event_id"]) < 0 ||
    typeof value["updated_at"] !== "string"
  ) {
    throw invalidConfiguration(path);
  }
  return {
    remote: value["remote"],
    project: value["project"],
    subscriber: value["subscriber"],
    event_id: Number(value["event_id"]),
    updated_at: value["updated_at"],
  };
}

export function createEventCursorStore(options: EventCursorStoreOptions): EventCursorStore {
  const now = options.now ?? (() => new Date());
  const processId = options.processId ?? process.pid;

  function load(): EventCursorConfiguration {
    ensureBaseDirectories(options.paths);
    if (!existsSync(options.paths.eventCursors)) return {version: 1, cursors: {}};
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(options.paths.eventCursors, "utf8"));
    } catch (error: unknown) {
      throw invalidConfiguration(options.paths.eventCursors, error);
    }
    if (!isRecord(value) || value["version"] !== 1 || !isRecord(value["cursors"])) {
      throw invalidConfiguration(options.paths.eventCursors);
    }
    return {
      version: 1,
      cursors: Object.fromEntries(
        Object.entries(value["cursors"]).map(([key, entry]) => [
          key,
          parseEntry(entry, options.paths.eventCursors),
        ]),
      ),
    };
  }

  function saveConfiguration(configuration: EventCursorConfiguration): void {
    ensureBaseDirectories(options.paths);
    const temporary = join(
      dirname(options.paths.eventCursors),
      `.${basename(options.paths.eventCursors)}.${processId}.tmp`,
    );
    try {
      writeFileSync(temporary, `${prettyJson(configuration)}\n`, {encoding: "utf8", mode: 0o600});
      try {
        chmodSync(temporary, 0o600);
      } catch (error: unknown) {
        if (!isPermissionError(error)) throw error;
      }
      renameSync(temporary, options.paths.eventCursors);
    } finally {
      rmSync(temporary, {force: true});
    }
  }

  function get(remote: string, project: string, subscriber: string): number {
    const key = cursorKey(remote, project, subscriber);
    const entry = load().cursors[key];
    if (!entry) return 0;
    if (
      entry.remote !== remote ||
      entry.project !== project ||
      entry.subscriber !== subscriber
    ) {
      throw invalidConfiguration(options.paths.eventCursors);
    }
    return entry.event_id;
  }

  function save(
    remote: string,
    project: string,
    subscriber: string,
    eventId: number,
  ): EventCursorSaveResult {
    if (!Number.isSafeInteger(eventId) || eventId < 0) {
      throw new CommonsError("event id must be a non-negative safe integer", {
        code: "invalid_event_cursor",
      });
    }
    const key = cursorKey(remote, project, subscriber);
    ensureBaseDirectories(options.paths);
    const releaseLock = acquireFileLock(`${options.paths.eventCursors}.lock`, {
      timeoutMs: CONFIGURATION_LOCK_TIMEOUT_MS,
      busyCode: "event_cursor_lock_timeout",
      busyMessage: "timed out waiting for the event cursor store lock",
    });
    try {
      const configuration = load();
      const previous = configuration.cursors[key];
      const previousEventId = previous?.event_id ?? 0;
      if (eventId < previousEventId) {
        throw new CommonsError("event cursor cannot move backwards", {
          code: "event_cursor_regression",
          details: {event_id: eventId, previous_event_id: previousEventId},
        });
      }
      const updatedAt = eventId === previousEventId && previous
        ? previous.updated_at
        : utcTimestamp(now);
      if (!previous || eventId > previousEventId) {
        configuration.cursors[key] = {
          remote,
          project,
          subscriber,
          event_id: eventId,
          updated_at: updatedAt,
        };
        saveConfiguration(configuration);
      }
      return {
        ok: true,
        remote,
        project,
        subscriber,
        event_id: eventId,
        previous_event_id: previousEventId,
        updated_at: updatedAt,
      };
    } finally {
      releaseLock();
    }
  }

  function acquireSubscriber(remote: string, project: string, subscriber: string): () => void {
    const key = cursorKey(remote, project, subscriber);
    ensureBaseDirectories(options.paths);
    const digest = createHash("sha256").update(key, "utf8").digest("hex");
    return acquireFileLock(join(dirname(options.paths.eventCursors), `event-subscriber-${digest}.lock`), {
      timeoutMs: 0,
      busyCode: "event_subscriber_already_running",
      busyMessage: "another process is already consuming this event cursor",
    });
  }

  function acquireSubscriptionMutation(
    remote: string,
    project: string,
    subscriber: string,
  ): () => void {
    const key = cursorKey(remote, project, subscriber);
    ensureBaseDirectories(options.paths);
    const digest = createHash("sha256").update(key, "utf8").digest("hex");
    return acquireFileLock(
      join(dirname(options.paths.eventCursors), `subscription-mutation-${digest}.lock`),
      {
        timeoutMs: CONFIGURATION_LOCK_TIMEOUT_MS,
        busyCode: "subscription_mutation_lock_timeout",
        busyMessage: "timed out waiting for another subscription mutation",
      },
    );
  }

  return {get, save, acquireSubscriber, acquireSubscriptionMutation};
}
