import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import {posixShellJoin, redactSecrets} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAuditEvent} from "./local-store.js";

export interface LocalOperationRecord {
  operation_id: string;
  lease_id: string | null;
  resource_id: string | null;
  mode: string | null;
  command: string | null;
  state: string;
  exit_code: number | null;
  started_at: string;
  completed_at: string | null;
}

export interface LocalOperationStartInput {
  leaseId: string;
  resourceId: string;
  mode: string;
  command: readonly string[];
  actorAgentId?: string | null;
}

export interface LocalOperationFinishInput {
  state: "completed" | "failed";
  exitCode: number | null;
  actorAgentId?: string | null;
  errorType?: string | null;
}

export interface LocalOperationMutation {
  operation: LocalOperationRecord;
  audit: LocalAuditEvent;
}

export interface LocalOperationOperations {
  startOperation(input: LocalOperationStartInput): LocalOperationMutation;
  finishOperation(operationId: string, input: LocalOperationFinishInput): LocalOperationMutation;
}

export interface CreateLocalOperationOperationsOptions {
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

function operationRecord(value: unknown): LocalOperationRecord {
  if (value === undefined) throw new CommonsError("operation record was not persisted");
  return value as LocalOperationRecord;
}

const SEPARATE_SECRET_OPTION =
  /^--(?:[a-z0-9_-]+[-_])?(?:api[-_]?key|token|secret|password|private[-_]?key)$/iu;

function redactedCommand(command: readonly string[]): string {
  const redactedArgv = command.map((argument, index) => {
    const previous = command[index - 1];
    if (previous !== undefined && SEPARATE_SECRET_OPTION.test(previous)) return "[REDACTED]";
    return redactSecrets(argument).value;
  });
  return posixShellJoin(redactedArgv);
}

export function createLocalOperationOperations(
  options: CreateLocalOperationOperationsOptions,
): LocalOperationOperations {
  const startOperation = options.database.transaction(
    (input: LocalOperationStartInput): LocalOperationMutation => {
      const operationId = options.makeId("op");
      const createdAt = options.now();
      const command = redactedCommand(input.command);
      options.database
        .prepare(
          `INSERT INTO operations(
            operation_id, lease_id, resource_id, mode, command, state, started_at
          ) VALUES(?, ?, ?, ?, ?, 'running', ?)`,
        )
        .run(operationId, input.leaseId, input.resourceId, input.mode, command, createdAt);
      const audit = options.appendAudit(
        "operation.started",
        {operation_id: operationId, command, lease_id: input.leaseId},
        createdAt,
        input.actorAgentId ?? null,
        null,
        input.resourceId,
      );
      return {
        operation: operationRecord(
          options.database
            .prepare("SELECT * FROM operations WHERE operation_id = ?")
            .get(operationId),
        ),
        audit,
      };
    },
  );
  const finishOperation = options.database.transaction(
    (operationId: string, input: LocalOperationFinishInput): LocalOperationMutation => {
      const operation = options.database
        .prepare("SELECT * FROM operations WHERE operation_id = ?")
        .get(operationId) as LocalOperationRecord | undefined;
      if (!operation) throw new CommonsError(`unknown operation: ${operationId}`);
      if (operation.state !== "running") {
        throw new CommonsError(`operation is not running: ${operationId}`, {
          code: "operation_not_running",
          details: {operation_id: operationId, state: operation.state},
        });
      }
      const completedAt = options.now();
      options.database
        .prepare(
          "UPDATE operations SET state = ?, exit_code = ?, completed_at = ? WHERE operation_id = ?",
        )
        .run(input.state, input.exitCode, completedAt, operationId);
      const audit = options.appendAudit(
        `operation.${input.state}`,
        {
          operation_id: operationId,
          exit_code: input.exitCode,
          ...(input.errorType === undefined || input.errorType === null
            ? {}
            : {error_type: input.errorType}),
        },
        completedAt,
        input.actorAgentId ?? null,
        null,
        operation.resource_id,
      );
      return {
        operation: operationRecord(
          options.database
            .prepare("SELECT * FROM operations WHERE operation_id = ?")
            .get(operationId),
        ),
        audit,
      };
    },
  );
  return {
    startOperation: (input) => startOperation.immediate(input),
    finishOperation: (operationId, input) => finishOperation.immediate(operationId, input),
  };
}
