import {createHash} from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {homedir} from "node:os";
import {basename, isAbsolute, join, relative, resolve, sep} from "node:path";
import {isUtf8} from "node:buffer";
import type Database from "better-sqlite3";
import type {CommonsPaths} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {redactSecrets} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAuditEvent} from "./local-store.js";

export interface LocalArtifactRecord {
  artifact_id: string;
  task_id: string | null;
  artifact_type: string;
  visibility: string;
  source_path: string;
  stored_path: string | null;
  sha256: string | null;
  created_at: string;
}

export interface LocalArtifactAttachInput {
  taskId?: string | null;
  artifactType: string;
  sourcePath: string;
  visibility?: string;
  baseDirectory?: string;
}

export interface LocalArtifactAttachResult {
  artifact_id: string;
  stored_path: string;
  sha256: string;
  redacted: boolean;
  visibility: string;
}

export interface LocalArtifactMutation {
  artifact: LocalArtifactRecord;
  audit: LocalAuditEvent;
  result: LocalArtifactAttachResult;
}

export interface LocalArtifactOperations {
  attachArtifact(input: LocalArtifactAttachInput): LocalArtifactMutation;
  listArtifacts(taskId?: string | null): LocalArtifactRecord[];
  getArtifact(artifactId: string): LocalArtifactRecord;
}

export interface CreateLocalArtifactOperationsOptions {
  database: Database.Database;
  paths: Pick<CommonsPaths, "artifacts">;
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

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String((error as {code?: unknown}).code ?? "")
    : null;
}

function expandUserPath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith(`~${sep}`) || path.startsWith("~/") || path.startsWith("~\\")) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

function hasTraversal(path: string): boolean {
  return path.split(/[\\/]/u).includes("..");
}

function sourceFile(path: string, baseDirectory: string): {canonical: string; data: Buffer} {
  if (hasTraversal(path)) {
    throw new CommonsError(`artifact path traversal is not allowed: ${path}`, {
      code: "artifact_path_traversal",
      details: {path},
    });
  }
  const input = resolve(baseDirectory, expandUserPath(path));
  let inputStats;
  try {
    inputStats = lstatSync(input);
  } catch (error: unknown) {
    throw new CommonsError(`artifact path is not a file: ${path}`, {
      code: "artifact_source_not_file",
      details: {path},
      cause: error,
    });
  }
  if (inputStats.isSymbolicLink()) {
    throw new CommonsError(`artifact path must not be a symlink: ${path}`, {
      code: "artifact_source_symlink",
      details: {path},
    });
  }
  const canonical = realpathSync(input);
  if (!statSync(canonical).isFile()) {
    throw new CommonsError(`artifact path is not a file: ${path}`, {
      code: "artifact_source_not_file",
      details: {path},
    });
  }
  let descriptor: number | null = null;
  try {
    descriptor = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isFile()) {
      throw new CommonsError(`artifact path is not a file: ${path}`, {
        code: "artifact_source_not_file",
        details: {path},
      });
    }
    return {canonical, data: readFileSync(descriptor)};
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    throw new CommonsError(`artifact source cannot be read: ${path}`, {
      code: "artifact_source_unreadable",
      details: {path},
      cause: error,
    });
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function artifactScope(taskId: string | null): string {
  if (taskId === null) return "unscoped";
  if (
    taskId.length === 0 ||
    taskId === "." ||
    taskId === ".." ||
    taskId.includes("/") ||
    taskId.includes("\\") ||
    taskId.includes("\0")
  ) {
    throw new CommonsError(`artifact task scope is not path-safe: ${taskId}`, {
      code: "artifact_task_scope_invalid",
      details: {task_id: taskId},
    });
  }
  return taskId;
}

function containedBy(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function artifactDirectory(rootPath: string, scope: string): {root: string; directory: string} {
  try {
    if (lstatSync(rootPath).isSymbolicLink()) {
      throw new CommonsError("artifact root must not be a symlink", {
        code: "artifact_destination_symlink",
        details: {path: rootPath},
      });
    }
    const root = realpathSync(rootPath);
    const requested = join(root, scope);
    if (existsSync(requested) && lstatSync(requested).isSymbolicLink()) {
      throw new CommonsError(`artifact destination must not be a symlink: ${requested}`, {
        code: "artifact_destination_symlink",
        details: {path: requested},
      });
    }
    mkdirSync(requested, {mode: 0o700, recursive: true});
    chmodSync(requested, 0o700);
    const directory = realpathSync(requested);
    if (!containedBy(root, directory)) {
      throw new CommonsError("artifact destination escapes the configured artifact root", {
        code: "artifact_destination_escape",
        details: {root, destination: directory},
      });
    }
    return {root, directory};
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    throw new CommonsError("artifact destination cannot be prepared", {
      code: "artifact_destination_unavailable",
      details: {path: rootPath, scope},
      cause: error,
    });
  }
}

function artifactRecord(value: unknown): LocalArtifactRecord {
  return {...(value as LocalArtifactRecord)};
}

export function createLocalArtifactOperations(
  options: CreateLocalArtifactOperationsOptions,
): LocalArtifactOperations {
  const persistArtifact = options.database.transaction(
    (
      artifact: LocalArtifactRecord,
      redacted: boolean,
    ): {artifact: LocalArtifactRecord; audit: LocalAuditEvent} => {
      options.database
        .prepare(
          `INSERT INTO artifacts(
             artifact_id, task_id, artifact_type, visibility, source_path, stored_path, sha256,
             created_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          artifact.artifact_id,
          artifact.task_id,
          artifact.artifact_type,
          artifact.visibility,
          artifact.source_path,
          artifact.stored_path,
          artifact.sha256,
          artifact.created_at,
        );
      const audit = options.appendAudit(
        "artifact.attached",
        {
          artifact_id: artifact.artifact_id,
          type: artifact.artifact_type,
          redacted,
          visibility: artifact.visibility,
        },
        artifact.created_at,
        null,
        artifact.task_id,
      );
      return {
        artifact: artifactRecord(
          options.database
            .prepare("SELECT * FROM artifacts WHERE artifact_id = ?")
            .get(artifact.artifact_id),
        ),
        audit,
      };
    },
  );

  return {
    attachArtifact: (input) => {
      const taskId = input.taskId ?? null;
      const visibility = input.artifactType === "secret-risk"
        ? "human-only"
        : (input.visibility ?? "workspace");
      const source = sourceFile(input.sourcePath, input.baseDirectory ?? process.cwd());
      const scope = artifactScope(taskId);
      const {root, directory} = artifactDirectory(options.paths.artifacts, scope);
      const artifactId = options.makeId("artifact");
      const storedPath = join(directory, `${artifactId}-${basename(source.canonical)}`);
      if (!containedBy(root, storedPath)) {
        throw new CommonsError("artifact destination escapes the configured artifact root", {
          code: "artifact_destination_escape",
          details: {root, destination: storedPath},
        });
      }
      const redaction = isUtf8(source.data)
        ? redactSecrets(source.data.toString("utf8"))
        : {value: source.data, redacted: false};
      const storedBytes = typeof redaction.value === "string"
        ? Buffer.from(redaction.value, "utf8")
        : redaction.value;
      let destinationCreated = false;
      try {
        writeFileSync(storedPath, storedBytes, {flag: "wx", mode: 0o600});
        destinationCreated = true;
        chmodSync(storedPath, 0o600);
      } catch (error: unknown) {
        if (destinationCreated) rmSync(storedPath, {force: true});
        if (nodeErrorCode(error) === "EEXIST") {
          throw new CommonsError(`artifact destination already exists: ${storedPath}`, {
            code: "artifact_destination_exists",
            details: {path: storedPath},
            cause: error,
          });
        }
        throw new CommonsError(`artifact destination cannot be written: ${storedPath}`, {
          code: "artifact_write_failed",
          details: {path: storedPath},
          cause: error,
        });
      }
      const digest = createHash("sha256").update(storedBytes).digest("hex");
      const createdAt = options.now();
      const record: LocalArtifactRecord = {
        artifact_id: artifactId,
        task_id: taskId,
        artifact_type: input.artifactType,
        visibility,
        source_path: source.canonical,
        stored_path: storedPath,
        sha256: digest,
        created_at: createdAt,
      };
      let persisted: {artifact: LocalArtifactRecord; audit: LocalAuditEvent};
      try {
        persisted = persistArtifact.immediate(record, redaction.redacted);
      } catch (error: unknown) {
        rmSync(storedPath, {force: true});
        throw new CommonsError("artifact metadata could not be persisted", {
          code: "artifact_persistence_failed",
          details: {artifact_id: artifactId},
          cause: error,
        });
      }
      return {
        ...persisted,
        result: {
          artifact_id: artifactId,
          stored_path: storedPath,
          sha256: digest,
          redacted: redaction.redacted,
          visibility,
        },
      };
    },
    listArtifacts: (taskId = null) => {
      const rows = taskId
        ? options.database
            .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at DESC")
            .all(taskId)
        : options.database.prepare("SELECT * FROM artifacts ORDER BY created_at DESC").all();
      return rows.map(artifactRecord);
    },
    getArtifact: (artifactId) => {
      const row = options.database
        .prepare("SELECT * FROM artifacts WHERE artifact_id = ?")
        .get(artifactId);
      if (!row) {
        throw new CommonsError(`unknown artifact: ${artifactId}`, {
          code: "artifact_not_found",
          details: {artifact_id: artifactId},
        });
      }
      return artifactRecord(row);
    },
  };
}
