import {createHash, randomUUID} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {dirname, join} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {prettyJson, utcTimestamp} from "../core/index.js";
import type {DateFactory} from "../core/index.js";
import {withFileLockAcquisitionMutex} from "../process/file-lock-mutex.js";
import {inspectProcess} from "../process/process-identity.js";
import {
  readBoundedTextFile,
  readBoundedTextFileDescriptor,
  writePrivateFileAtomically,
} from "./filesystem.js";
import type {CommonsPaths} from "./paths.js";
import {ensureBaseDirectories} from "./paths.js";

interface EventCursorEntry {
  remote: string;
  project: string;
  subscriber: string;
  event_id: number;
  stream_id: string | null;
  event_hash: string | null;
  updated_at: string;
}

interface EventCursorConfiguration {
  version: 2;
  cursors: Record<string, EventCursorEntry>;
}

interface FileLockMetadata {
  pid: number;
  lock_id: string | null;
  process_token: string | null;
  created_at: string;
}

const CONFIGURATION_LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_INTERVAL_MS = 10;
const MALFORMED_LOCK_GRACE_MS = 30_000;
const MAXIMUM_LOCK_BYTES = 16 * 1024;
const MAXIMUM_CURSOR_CONFIGURATION_BYTES = 16 * 1_048_576;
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

export interface EventCursorCheckpoint {
  event_id: number;
  stream_id: string | null;
  event_hash: string | null;
  updated_at: string | null;
}

export interface EventCursorBinding {
  stream_id: string | null;
  event_hash: string | null;
}

export interface EventCursorStoreOptions {
  paths: CommonsPaths;
  now?: DateFactory;
  processId?: number;
}

export interface EventCursorStore {
  get(remote: string, project: string, subscriber: string): number;
  getCheckpoint(remote: string, project: string, subscriber: string): EventCursorCheckpoint;
  save(
    remote: string,
    project: string,
    subscriber: string,
    eventId: number,
    binding?: EventCursorBinding,
  ): EventCursorSaveResult;
  reset(
    remote: string,
    project: string,
    subscriber: string,
    streamId: string,
  ): EventCursorSaveResult;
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

function metadataFrom(value: unknown): FileLockMetadata | null {
  if (
    !isRecord(value)
    || !Number.isSafeInteger(value["pid"])
    || Number(value["pid"]) <= 0
    || typeof value["created_at"] !== "string"
    || (
      value["lock_id"] !== undefined
      && (typeof value["lock_id"] !== "string" || value["lock_id"].length < 8)
    )
    || (
      value["process_token"] !== undefined
      && value["process_token"] !== null
      && (
        typeof value["process_token"] !== "string"
        || !/^[0-9a-f]{64}$/u.test(value["process_token"])
      )
    )
  ) {
    return null;
  }
  return {
    pid: Number(value["pid"]),
    lock_id: typeof value["lock_id"] === "string" ? value["lock_id"] : null,
    process_token:
      typeof value["process_token"] === "string" ? value["process_token"] : null,
    created_at: value["created_at"],
  };
}

function ownerIsStale(metadata: FileLockMetadata): boolean {
  const inspection = inspectProcess(metadata.pid);
  if (inspection.alive === false) return true;
  if (inspection.alive !== true) return false;
  if (metadata.process_token !== null && inspection.token !== null) {
    return metadata.process_token !== inspection.token;
  }
  const createdAt = Date.parse(metadata.created_at);
  return inspection.started_at_ms !== null
    && Number.isFinite(createdAt)
    && inspection.started_at_ms > createdAt;
}

function lockStillMatches(
  path: string,
  opened: ReturnType<typeof fstatSync>,
  expectedContent: string,
): boolean {
  let descriptor: number | null = null;
  try {
    try {
      descriptor = openSync(
        path,
        constants.O_RDONLY
          | (constants.O_NONBLOCK ?? 0)
          | (constants.O_NOFOLLOW ?? 0),
      );
    } catch {
      return false;
    }
    const current = fstatSync(descriptor);
    const content = readBoundedTextFileDescriptor(descriptor, MAXIMUM_LOCK_BYTES);
    return current.isFile()
      && current.dev === opened.dev
      && current.ino === opened.ino
      && content === expectedContent;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function removeStaleLock(path: string): boolean {
  let descriptor: number | null = null;
  try {
    try {
      descriptor = openSync(
        path,
        constants.O_RDONLY
          | (constants.O_NONBLOCK ?? 0)
          | (constants.O_NOFOLLOW ?? 0),
      );
    } catch (error: unknown) {
      return hasErrorCode(error, "ENOENT");
    }
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > MAXIMUM_LOCK_BYTES) return false;
    const content = readBoundedTextFileDescriptor(descriptor, MAXIMUM_LOCK_BYTES);
    if (content === null) return false;
    let metadata: FileLockMetadata | null = null;
    try {
      metadata = metadataFrom(JSON.parse(content) as unknown);
    } catch {
      metadata = null;
    }
    if (metadata !== null) {
      if (!ownerIsStale(metadata)) return false;
    } else if (Date.now() - opened.mtimeMs < MALFORMED_LOCK_GRACE_MS) {
      return false;
    }
    if (!lockStillMatches(path, opened, content)) return false;
    rmSync(path, {force: true});
    return true;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function acquireFileLock(
  path: string,
  options: {timeoutMs: number; busyCode: string; busyMessage: string},
): () => void {
  const deadline = Date.now() + options.timeoutMs;
  const processId = process.pid;
  const processToken = inspectProcess(processId).token;
  while (true) {
    try {
      return withFileLockAcquisitionMutex(
        join(dirname(path), ".commons-file-lock-mutex.db"),
        () => {
          let descriptor: number | null = null;
          let created = false;
          let content = "";
          try {
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try {
                descriptor = openSync(
                  path,
                  constants.O_CREAT
                    | constants.O_EXCL
                    | constants.O_RDWR
                    | (constants.O_NOFOLLOW ?? 0),
                  0o600,
                );
                created = true;
                break;
              } catch (error: unknown) {
                if (!hasErrorCode(error, "EEXIST")) throw error;
                if (attempt === 0 && removeStaleLock(path)) continue;
                throw error;
              }
            }
            if (descriptor === null) {
              throw new CommonsError(options.busyMessage, {code: options.busyCode});
            }
            content = `${prettyJson({
              pid: processId,
              lock_id: `cursor_lock_${randomUUID().replaceAll("-", "")}`,
              process_token: processToken,
              created_at: new Date().toISOString(),
            })}\n`;
            writeFileSync(descriptor, content, "utf8");
            let released = false;
            return () => {
              if (released) return;
              released = true;
              try {
                const owned = fstatSync(descriptor ?? -1);
                if (lockStillMatches(path, owned, content)) rmSync(path, {force: true});
              } finally {
                if (descriptor !== null) closeSync(descriptor);
                descriptor = null;
              }
            };
          } catch (error: unknown) {
            if (descriptor !== null) {
              if (created) {
                try {
                  const owned = fstatSync(descriptor);
                  if (lockStillMatches(path, owned, content)) rmSync(path, {force: true});
                } catch {
                  // Preserve the original lock acquisition error.
                }
              }
              closeSync(descriptor);
            }
            throw error;
          }
        },
        Math.max(1_000, options.timeoutMs),
      );
    } catch (error: unknown) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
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

function validStreamId(value: unknown): value is string {
  return typeof value === "string" && /^stream_[0-9a-f]{32}$/u.test(value);
}

function validEventHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function parseEntry(value: unknown, path: string, version: 1 | 2): EventCursorEntry {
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
  const eventId = Number(value["event_id"]);
  const streamId = version === 1 ? null : value["stream_id"];
  const eventHash = version === 1 ? null : value["event_hash"];
  if (
    (streamId !== null && !validStreamId(streamId))
    || (eventHash !== null && !validEventHash(eventHash))
    || (eventHash !== null && streamId === null)
    || (eventId > 0 && (streamId === null) !== (eventHash === null))
    || (eventId === 0 && eventHash !== null)
  ) {
    throw invalidConfiguration(path);
  }
  return {
    remote: value["remote"],
    project: value["project"],
    subscriber: value["subscriber"],
    event_id: eventId,
    stream_id: streamId,
    event_hash: eventHash,
    updated_at: value["updated_at"],
  };
}

function validateBinding(binding: EventCursorBinding, eventId: number): void {
  if (
    (binding.stream_id !== null && !validStreamId(binding.stream_id))
    || (binding.event_hash !== null && !validEventHash(binding.event_hash))
    || (binding.event_hash !== null && binding.stream_id === null)
    || (eventId > 0 && (binding.stream_id === null) !== (binding.event_hash === null))
    || (eventId === 0 && binding.event_hash !== null)
  ) {
    throw new CommonsError("event cursor binding is invalid", {
      code: "invalid_event_cursor_binding",
    });
  }
}

export function createEventCursorStore(options: EventCursorStoreOptions): EventCursorStore {
  const now = options.now ?? (() => new Date());
  const processId = options.processId ?? process.pid;

  function load(): EventCursorConfiguration {
    ensureBaseDirectories(options.paths);
    let content: string | null;
    try {
      content = readBoundedTextFile(options.paths.eventCursors, {
        maximumBytes: MAXIMUM_CURSOR_CONFIGURATION_BYTES,
        allowMissing: true,
        label: "event cursor config",
        tooLargeCode: "event_cursor_config_too_large",
        unreadableCode: "event_cursor_config_unreadable",
      });
    } catch (error: unknown) {
      throw invalidConfiguration(options.paths.eventCursors, error);
    }
    if (content === null) return {version: 2, cursors: {}};
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch (error: unknown) {
      throw invalidConfiguration(options.paths.eventCursors, error);
    }
    if (
      !isRecord(value)
      || (value["version"] !== 1 && value["version"] !== 2)
      || !isRecord(value["cursors"])
    ) {
      throw invalidConfiguration(options.paths.eventCursors);
    }
    const version = value["version"];
    return {
      version: 2,
      cursors: Object.fromEntries(
        Object.entries(value["cursors"]).map(([key, entry]) => [
          key,
          parseEntry(entry, options.paths.eventCursors, version),
        ]),
      ),
    };
  }

  function saveConfiguration(configuration: EventCursorConfiguration): void {
    ensureBaseDirectories(options.paths);
    writePrivateFileAtomically(options.paths.eventCursors, `${prettyJson(configuration)}\n`, {
      processId,
    });
  }

  function get(remote: string, project: string, subscriber: string): number {
    return getCheckpoint(remote, project, subscriber).event_id;
  }

  function getCheckpoint(
    remote: string,
    project: string,
    subscriber: string,
  ): EventCursorCheckpoint {
    const key = cursorKey(remote, project, subscriber);
    const entry = load().cursors[key];
    if (!entry) {
      return {event_id: 0, stream_id: null, event_hash: null, updated_at: null};
    }
    if (
      entry.remote !== remote ||
      entry.project !== project ||
      entry.subscriber !== subscriber
    ) {
      throw invalidConfiguration(options.paths.eventCursors);
    }
    return {
      event_id: entry.event_id,
      stream_id: entry.stream_id,
      event_hash: entry.event_hash,
      updated_at: entry.updated_at,
    };
  }

  function save(
    remote: string,
    project: string,
    subscriber: string,
    eventId: number,
    binding?: EventCursorBinding,
  ): EventCursorSaveResult {
    if (!Number.isSafeInteger(eventId) || eventId < 0) {
      throw new CommonsError("event id must be a non-negative safe integer", {
        code: "invalid_event_cursor",
      });
    }
    if (binding !== undefined) validateBinding(binding, eventId);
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
      const nextStreamId = binding === undefined
        ? (eventId === previousEventId ? (previous?.stream_id ?? null) : null)
        : binding.stream_id;
      const nextEventHash = binding === undefined
        ? (eventId === previousEventId ? (previous?.event_hash ?? null) : null)
        : binding.event_hash;
      if (
        previous !== undefined
        && previous.stream_id !== null
        && nextStreamId !== null
        && previous.stream_id !== nextStreamId
      ) {
        throw new CommonsError("event cursor belongs to a different Relay event stream", {
          code: "event_stream_mismatch",
          remediation: "Reset the subscription before accepting events from another stream.",
        });
      }
      if (
        previous !== undefined
        && eventId === previousEventId
        && previous.event_hash !== null
        && nextEventHash !== null
        && previous.event_hash !== nextEventHash
      ) {
        throw new CommonsError("event cursor was replayed with a different hash", {
          code: "event_cursor_conflict",
          details: {event_id: eventId},
        });
      }
      const changed = !previous
        || eventId !== previousEventId
        || nextStreamId !== previous.stream_id
        || nextEventHash !== previous.event_hash;
      const updatedAt = changed ? utcTimestamp(now) : previous.updated_at;
      if (changed) {
        configuration.cursors[key] = {
          remote,
          project,
          subscriber,
          event_id: eventId,
          stream_id: nextStreamId,
          event_hash: nextEventHash,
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

  function reset(
    remote: string,
    project: string,
    subscriber: string,
    streamId: string,
  ): EventCursorSaveResult {
    validateBinding({stream_id: streamId, event_hash: null}, 0);
    const key = cursorKey(remote, project, subscriber);
    ensureBaseDirectories(options.paths);
    const releaseLock = acquireFileLock(`${options.paths.eventCursors}.lock`, {
      timeoutMs: CONFIGURATION_LOCK_TIMEOUT_MS,
      busyCode: "event_cursor_lock_timeout",
      busyMessage: "timed out waiting for the event cursor store lock",
    });
    try {
      const configuration = load();
      const previousEventId = configuration.cursors[key]?.event_id ?? 0;
      const updatedAt = utcTimestamp(now);
      configuration.cursors[key] = {
        remote,
        project,
        subscriber,
        event_id: 0,
        stream_id: streamId,
        event_hash: null,
        updated_at: updatedAt,
      };
      saveConfiguration(configuration);
      return {
        ok: true,
        remote,
        project,
        subscriber,
        event_id: 0,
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

  return {
    get,
    getCheckpoint,
    save,
    reset,
    acquireSubscriber,
    acquireSubscriptionMutation,
  };
}
