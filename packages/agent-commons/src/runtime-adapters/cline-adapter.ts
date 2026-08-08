import {createHash} from "node:crypto";
import {realpathSync} from "node:fs";
import {isAbsolute, relative, resolve, sep} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson} from "../core/index.js";
import {
  parseRuntimeHookEnvelope,
  parseRuntimeHookResult,
  type RuntimeHookEnvelope,
  type RuntimeHookResult,
} from "./protocol.js";

export const CLINE_HOOK_EVENT_NAMES = [
  "agent_start",
  "agent_resume",
  "agent_abort",
  "agent_end",
  "agent_error",
  "tool_call",
  "tool_result",
  "prompt_submit",
  "pre_compact",
  "session_shutdown",
] as const;

export type ClineHookEventName = typeof CLINE_HOOK_EVENT_NAMES[number];

export interface ClineHookTranslation {
  native_event: ClineHookEventName;
  envelope: RuntimeHookEnvelope;
}

const nativeEvents = new Set<ClineHookEventName>(CLINE_HOOK_EVENT_NAMES);
const retainedToolKeys = [
  "command",
  "patch",
  "file_path",
  "filePath",
  "notebook_path",
  "path",
  "target_file",
  "targetFile",
] as const;

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CommonsError(`Cline hook ${label} must be an object`, {
      code: "runtime_hook_invalid",
    });
  }
  return value as Record<string, unknown>;
}

function requiredString(
  value: Record<string, unknown>,
  field: string,
  maximum = 4_096,
): string {
  const candidate = value[field];
  if (typeof candidate !== "string" || !candidate.trim()) {
    throw new CommonsError(`Cline hook ${field} is required`, {
      code: "runtime_hook_invalid",
      details: {field},
    });
  }
  if (candidate.length > maximum) {
    throw new CommonsError(`Cline hook ${field} exceeds its size limit`, {
      code: "runtime_hook_invalid",
      details: {field, maximum},
    });
  }
  return candidate;
}

function optionalString(
  value: Record<string, unknown>,
  field: string,
  maximum = 4_096,
): string | undefined {
  const candidate = value[field];
  if (candidate === null || candidate === undefined || candidate === "") return undefined;
  if (typeof candidate !== "string" || candidate.length > maximum) {
    throw new CommonsError(`Cline hook ${field} is invalid`, {
      code: "runtime_hook_invalid",
      details: {field, maximum},
    });
  }
  return candidate;
}

function optionalInteger(
  value: Record<string, unknown>,
  field: string,
): number | undefined {
  const candidate = value[field];
  if (candidate === undefined) return undefined;
  if (!Number.isSafeInteger(candidate) || (candidate as number) < 0) {
    throw new CommonsError(`Cline hook ${field} must be a non-negative integer`, {
      code: "runtime_hook_invalid",
      details: {field},
    });
  }
  return candidate as number;
}

function nativeEvent(value: Record<string, unknown>): ClineHookEventName {
  const event = requiredString(value, "hookName", 128);
  if (!nativeEvents.has(event as ClineHookEventName)) {
    throw new CommonsError(`unsupported Cline hook event: ${event}`, {
      code: "runtime_hook_unsupported",
      details: {event},
    });
  }
  return event as ClineHookEventName;
}

function canonicalPath(value: string): string {
  const absolute = resolve(value);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function workspace(input: Record<string, unknown>): {
  value: RuntimeHookEnvelope["workspace"];
  rawRoot: string;
} {
  const rawRoots = input["workspaceRoots"];
  if (!Array.isArray(rawRoots) || rawRoots.length === 0 || rawRoots.length > 32) {
    throw new CommonsError("Cline hook workspaceRoots must contain 1 to 32 paths", {
      code: "runtime_hook_invalid",
      details: {field: "workspaceRoots"},
    });
  }
  const roots = [...new Set(rawRoots.map((candidate) => {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.length > 4_096) {
      throw new CommonsError("Cline hook workspaceRoots contains an invalid path", {
        code: "runtime_hook_invalid",
        details: {field: "workspaceRoots"},
      });
    }
    return canonicalPath(candidate);
  }))];
  return {
    value: {cwd: roots[0]!, roots},
    rawRoot: rawRoots[0] as string,
  };
}

function canonicalToolPath(value: string, rawRoot: string, root: string): string {
  if (!isAbsolute(value)) return value;
  const descendant = relative(resolve(rawRoot), resolve(value));
  if (
    descendant === ""
    || descendant === ".."
    || descendant.startsWith(`..${sep}`)
    || isAbsolute(descendant)
  ) {
    return value;
  }
  return resolve(root, descendant);
}

function reducedToolInput(
  value: unknown,
  rawRoot: string,
  root: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const reduced: Record<string, unknown> = {};
  for (const key of retainedToolKeys) {
    const candidate = source[key];
    if (typeof candidate !== "string") continue;
    reduced[key] = key === "command" || key === "patch"
      ? candidate
      : canonicalToolPath(candidate, rawRoot, root);
  }
  if (Array.isArray(source["paths"])) {
    reduced["paths"] = source["paths"]
      .filter((candidate): candidate is string => typeof candidate === "string")
      .map((candidate) => canonicalToolPath(candidate, rawRoot, root))
      .slice(0, 32);
  }
  return reduced;
}

function logicalSessionId(input: Record<string, unknown>, taskId: string): string {
  requiredString(input, "agent_id", 512);
  const sessionContext = input["sessionContext"] === undefined
    ? undefined
    : record(input["sessionContext"], "sessionContext");
  const rootSessionId = sessionContext === undefined
    ? taskId
    : optionalString(sessionContext, "rootSessionId", 512) ?? taskId;
  const digest = createHash("sha256")
    .update(rootSessionId)
    .update("\0")
    .update(taskId)
    .digest("hex");
  return `cline-agent:${digest}`;
}

function turnId(iteration: number | undefined): string | undefined {
  return iteration === undefined ? undefined : `iteration:${String(iteration)}`;
}

function toolCallFields(
  input: Record<string, unknown>,
  root: RuntimeHookEnvelope["workspace"],
  rawRoot: string,
): Pick<RuntimeHookEnvelope, "event" | "turn_id" | "tool"> {
  const iteration = optionalInteger(input, "iteration");
  const currentTurn = turnId(iteration);
  const call = record(input["tool_call"], "tool_call");
  return {
    event: "tool_before",
    ...(currentTurn === undefined ? {} : {turn_id: currentTurn}),
    tool: {
      name: requiredString(call, "name", 256),
      call_id: requiredString(call, "id", 512),
      input: reducedToolInput(call["input"], rawRoot, root.cwd),
    },
  };
}

function toolResultFields(
  input: Record<string, unknown>,
  root: RuntimeHookEnvelope["workspace"],
  rawRoot: string,
): Pick<RuntimeHookEnvelope, "event" | "turn_id" | "tool"> {
  const iteration = optionalInteger(input, "iteration");
  const currentTurn = turnId(iteration);
  const result = record(input["tool_result"], "tool_result");
  const post = input["postToolUse"] === undefined
    ? undefined
    : record(input["postToolUse"], "postToolUse");
  const duration = result["durationMs"] ?? post?.["executionTimeMs"];
  if (
    duration !== undefined
    && (!Number.isSafeInteger(duration) || (duration as number) < 0 || (duration as number) > 86_400_000)
  ) {
    throw new CommonsError("Cline hook tool duration is invalid", {
      code: "runtime_hook_invalid",
      details: {field: "durationMs"},
    });
  }
  const failed = result["error"] !== undefined || post?.["success"] === false;
  return {
    event: "tool_after",
    ...(currentTurn === undefined ? {} : {turn_id: currentTurn}),
    tool: {
      name: requiredString(result, "name", 256),
      call_id: requiredString(result, "id", 512),
      input: reducedToolInput(result["input"], rawRoot, root.cwd),
      outcome: failed ? "failed" : "succeeded",
      ...(duration === undefined ? {} : {duration_ms: duration as number}),
    },
  };
}

function eventFields(
  input: Record<string, unknown>,
  event: ClineHookEventName,
  root: RuntimeHookEnvelope["workspace"],
  rawRoot: string,
): Pick<RuntimeHookEnvelope, "event" | "trigger" | "turn_id" | "tool"> {
  if (event === "agent_start") return {event: "session_start", trigger: "startup"};
  if (event === "agent_resume") return {event: "session_resume", trigger: "resume"};
  if (event === "prompt_submit") return {event: "prompt_submit"};
  if (event === "tool_call") return toolCallFields(input, root, rawRoot);
  if (event === "tool_result") return toolResultFields(input, root, rawRoot);
  if (event === "pre_compact") {
    const compact = record(input["preCompact"], "preCompact");
    const strategy = optionalString(compact, "compactionStrategy", 256)?.toLowerCase() ?? "";
    return {
      event: "context_compact_before",
      trigger: strategy.includes("manual") ? "manual" : "auto",
    };
  }
  if (event === "agent_end" || event === "agent_abort" || event === "agent_error") {
    return {event: "turn_stop"};
  }
  return {event: "session_end", trigger: "shutdown"};
}

function invocationId(identity: Record<string, unknown>): string {
  const digest = createHash("sha256").update(canonicalJson(identity)).digest("hex");
  return `cline:${digest}`;
}

export function translateClineHookInput(value: unknown): ClineHookTranslation {
  const input = record(value, "input");
  const event = nativeEvent(input);
  const taskId = requiredString(input, "taskId", 512);
  const occurredAt = requiredString(input, "timestamp", 128);
  const resolvedWorkspace = workspace(input);
  const root = resolvedWorkspace.value;
  const sessionId = logicalSessionId(input, taskId);
  const fields = eventFields(input, event, root, resolvedWorkspace.rawRoot);
  const identity = {
    session_id: sessionId,
    task_id: taskId,
    native_event: event,
    event: fields.event,
    ...(fields.tool?.call_id === undefined ? {occurred_at: occurredAt} : {}),
    ...(fields.turn_id === undefined ? {} : {turn_id: fields.turn_id}),
    ...(fields.trigger === undefined ? {} : {trigger: fields.trigger}),
    ...(fields.tool?.call_id === undefined ? {} : {tool_call_id: fields.tool.call_id}),
  };
  const envelope = parseRuntimeHookEnvelope({
    protocol_version: 1,
    runtime: "cline",
    ...fields,
    invocation_id: invocationId(identity),
    session_id: sessionId,
    task_id: taskId,
    native_event: event,
    occurred_at: occurredAt,
    workspace: root,
  });
  return {native_event: event, envelope};
}

function bounded(value: string, maximum = 4_096): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 3)}...`;
}

function failureMessage(result: RuntimeHookResult): string {
  return bounded(
    [
      result.reason ?? `Commons denied the tool call (${result.reason_code ?? "policy_denied"}).`,
      result.context,
    ].filter((part): part is string => Boolean(part)).join("\n"),
    2_048,
  );
}

export function renderClineHookOutput(
  event: ClineHookEventName,
  rawResult: RuntimeHookResult,
): Record<string, unknown> {
  const result = parseRuntimeHookResult(rawResult);
  if (event === "tool_call" && result.decision === "deny") {
    const message = failureMessage(result);
    return {cancel: true, contextModification: message, errorMessage: message};
  }
  if (result.context && (
    event === "agent_start"
    || event === "agent_resume"
    || event === "prompt_submit"
    || (event === "tool_call" && result.resource !== undefined)
  )) {
    return {contextModification: bounded(result.context)};
  }
  if (result.status === "failed") {
    return {
      errorMessage: bounded(
        result.reason ?? `Commons runtime hook failed (${result.reason_code ?? "unknown"}).`,
        2_048,
      ),
    };
  }
  return {};
}

function errorCode(error: unknown): string {
  return error instanceof CommonsError ? error.code : "runtime_hook_failed";
}

export function renderClineHookFailure(
  rawInput: unknown,
  error: unknown,
): Record<string, unknown> {
  const input = rawInput !== null && typeof rawInput === "object" && !Array.isArray(rawInput)
    ? rawInput as Record<string, unknown>
    : {};
  const event = input["hookName"];
  const message = bounded(
    `Commons runtime hook failed (${errorCode(error)}). Retry coordination before this tool call.`,
    2_048,
  );
  return event === "tool_call"
    ? {cancel: true, contextModification: message, errorMessage: message}
    : {errorMessage: message};
}
