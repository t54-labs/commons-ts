import type {RuntimeWakeInvocation, RuntimeWakeRuntime} from "./wake.js";

export const DEFAULT_RUNTIME_WAKE_OUTPUT_LIMIT_BYTES = 1_048_576;
export const DEFAULT_RUNTIME_WAKE_TERMINATION_GRACE_MS = 5_000;

export interface RuntimeWakeWorkerStartMessage {
  type: "start";
  invocation: RuntimeWakeInvocation;
  max_output_bytes: number;
  termination_grace_ms: number;
}

export interface RuntimeWakeWorkerCancelMessage {
  type: "cancel";
}

export type RuntimeWakeWorkerInput =
  | RuntimeWakeWorkerStartMessage
  | RuntimeWakeWorkerCancelMessage;

export interface RuntimeWakeWorkerReadyMessage {
  type: "ready";
}

export interface RuntimeWakeWorkerStartedMessage {
  type: "started";
  child_pid: number;
}

export type RuntimeWakeWorkerResultReason =
  | "completed"
  | "cancelled"
  | "timed_out"
  | "output_limit"
  | "spawn_error";

export interface RuntimeWakeWorkerResult {
  reason: RuntimeWakeWorkerResultReason;
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  stdout_bytes: number;
  stderr_bytes: number;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  output_valid: boolean;
}

export interface RuntimeWakeWorkerResultMessage {
  type: "result";
  result: RuntimeWakeWorkerResult;
}

export type RuntimeWakeWorkerOutput =
  | RuntimeWakeWorkerReadyMessage
  | RuntimeWakeWorkerStartedMessage
  | RuntimeWakeWorkerResultMessage;

type JsonRecord = Record<string, unknown>;

function parseJsonRecord(value: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as JsonRecord
      : null;
  } catch {
    return null;
  }
}

function jsonLines(value: string): JsonRecord[] | null {
  const lines = value.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return null;
  const parsed = lines.map(parseJsonRecord);
  return parsed.every((item) => item !== null) ? parsed as JsonRecord[] : null;
}

function nestedRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

export function runtimeWakeOutputIsValid(
  runtime: RuntimeWakeRuntime,
  stdout: string,
): boolean {
  const value = stdout.trim();
  if (!value) return false;
  if (runtime === "claude-code") {
    const result = parseJsonRecord(value);
    return result?.["type"] === "result"
      && result["subtype"] === "success"
      && result["is_error"] === false;
  }
  const events = jsonLines(value);
  if (events === null) return false;
  if (runtime === "codex") {
    const failed = events.some((event) =>
      event["type"] === "error" || event["type"] === "turn.failed");
    return !failed && events.some((event) => event["type"] === "turn.completed");
  }
  const failed = events.some((event) => {
    const nested = nestedRecord(event["event"]);
    return event["type"] === "error"
      || (event["type"] === "agent_event"
        && (nested?.["type"] === "error" || nested?.["type"] === "failed"));
  });
  return !failed && events.some((event) => {
    const nested = nestedRecord(event["event"]);
    return event["type"] === "agent_event" && nested?.["type"] === "done";
  });
}

export function isRuntimeWakeWorkerOutput(value: unknown): value is RuntimeWakeWorkerOutput {
  if (value === null || typeof value !== "object" || !("type" in value)) return false;
  if (value.type === "ready") return true;
  if (value.type === "started") {
    if (!("child_pid" in value)) return false;
    const childPid = value.child_pid;
    return typeof childPid === "number" && Number.isSafeInteger(childPid) && childPid > 1;
  }
  if (value.type !== "result" || !("result" in value)) return false;
  const result = value.result;
  if (result === null || typeof result !== "object") return false;
  const reason = "reason" in result ? result.reason : null;
  const exitCode = "exit_code" in result ? result.exit_code : undefined;
  const signal = "signal" in result ? result.signal : undefined;
  const stdoutBytes = "stdout_bytes" in result ? result.stdout_bytes : undefined;
  const stderrBytes = "stderr_bytes" in result ? result.stderr_bytes : undefined;
  return (
    typeof reason === "string"
    && ["completed", "cancelled", "timed_out", "output_limit", "spawn_error"].includes(reason)
    && (exitCode === null || (typeof exitCode === "number" && Number.isSafeInteger(exitCode)))
    && (signal === null || typeof signal === "string")
    && typeof stdoutBytes === "number"
    && Number.isSafeInteger(stdoutBytes)
    && stdoutBytes >= 0
    && typeof stderrBytes === "number"
    && Number.isSafeInteger(stderrBytes)
    && stderrBytes >= 0
    && "stdout_truncated" in result
    && typeof result.stdout_truncated === "boolean"
    && "stderr_truncated" in result
    && typeof result.stderr_truncated === "boolean"
    && "output_valid" in result
    && typeof result.output_valid === "boolean"
  );
}
