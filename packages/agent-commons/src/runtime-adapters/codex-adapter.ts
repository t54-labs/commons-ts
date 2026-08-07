import {createHash} from "node:crypto";
import {realpathSync} from "node:fs";
import {resolve} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson, utcTimestamp} from "../core/index.js";
import {
  parseRuntimeHookEnvelope,
  parseRuntimeHookResult,
  type RuntimeHookEnvelope,
  type RuntimeHookResult,
} from "./protocol.js";

export type CodexHookEventName =
  | "SessionStart"
  | "SessionEnd"
  | "PreToolUse"
  | "PostToolUse"
  | "PreCompact"
  | "PostCompact"
  | "UserPromptSubmit"
  | "Stop";

export interface CodexHookTranslation {
  native_event: CodexHookEventName;
  envelope: RuntimeHookEnvelope;
}

export interface TranslateCodexHookOptions {
  now?: () => Date;
}

const nativeEvents = new Set<CodexHookEventName>([
  "SessionStart",
  "SessionEnd",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "UserPromptSubmit",
  "Stop",
]);

const sessionSources = new Set(["startup", "resume", "clear", "compact"]);
const compactTriggers = new Set(["manual", "auto"]);
const retainedToolKeys = [
  "command",
  "patch",
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetFile",
] as const;

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CommonsError(`Codex hook ${label} must be an object`, {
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
    throw new CommonsError(`Codex hook ${field} is required`, {
      code: "runtime_hook_invalid",
      details: {field},
    });
  }
  if (candidate.length > maximum) {
    throw new CommonsError(`Codex hook ${field} exceeds its size limit`, {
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
): string | null {
  const candidate = value[field];
  if (candidate === null || candidate === undefined || candidate === "") return null;
  if (typeof candidate !== "string" || candidate.length > maximum) {
    throw new CommonsError(`Codex hook ${field} is invalid`, {
      code: "runtime_hook_invalid",
      details: {field, maximum},
    });
  }
  return candidate;
}

function nativeEvent(value: Record<string, unknown>): CodexHookEventName {
  const event = requiredString(value, "hook_event_name", 128);
  if (!nativeEvents.has(event as CodexHookEventName)) {
    throw new CommonsError(`unsupported Codex hook event: ${event}`, {
      code: "runtime_hook_unsupported",
      details: {event},
    });
  }
  return event as CodexHookEventName;
}

function reducedToolInput(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const reduced: Record<string, unknown> = {};
  for (const key of retainedToolKeys) {
    const candidate = source[key];
    if (typeof candidate === "string") reduced[key] = candidate;
  }
  if (Array.isArray(source["paths"])) {
    reduced["paths"] = source["paths"]
      .filter((candidate): candidate is string => typeof candidate === "string")
      .slice(0, 32);
  }
  return reduced;
}

function invocationId(identity: Record<string, unknown>): string {
  const digest = createHash("sha256").update(canonicalJson(identity)).digest("hex");
  return `codex:${digest}`;
}

function canonicalCwd(value: string): string {
  const absolute = resolve(value);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function eventFields(
  input: Record<string, unknown>,
  event: CodexHookEventName,
): Pick<RuntimeHookEnvelope, "event" | "trigger" | "turn_id" | "tool"> {
  if (event === "SessionStart") {
    const source = requiredString(input, "source", 32);
    if (!sessionSources.has(source)) {
      throw new CommonsError(`unsupported Codex SessionStart source: ${source}`, {
        code: "runtime_hook_invalid",
      });
    }
    const turnId = optionalString(input, "turn_id", 512);
    return {
      event: source === "resume" ? "session_resume" : "session_start",
      trigger: source as "startup" | "resume" | "clear" | "compact",
      ...(turnId === null ? {} : {turn_id: turnId}),
    };
  }
  if (event === "SessionEnd") {
    const reason = requiredString(input, "reason", 32);
    if (reason !== "other") {
      throw new CommonsError(`unsupported Codex SessionEnd reason: ${reason}`, {
        code: "runtime_hook_invalid",
      });
    }
    return {event: "session_end", trigger: "other"};
  }

  const turnId = requiredString(input, "turn_id", 512);
  if (event === "PreCompact" || event === "PostCompact") {
    const trigger = requiredString(input, "trigger", 32);
    if (!compactTriggers.has(trigger)) {
      throw new CommonsError(`unsupported Codex compaction trigger: ${trigger}`, {
        code: "runtime_hook_invalid",
      });
    }
    return {
      event: event === "PreCompact" ? "context_compact_before" : "context_compact_after",
      turn_id: turnId,
      trigger: trigger as "manual" | "auto",
    };
  }
  if (event === "UserPromptSubmit") return {event: "prompt_submit", turn_id: turnId};
  if (event === "Stop") return {event: "turn_stop", turn_id: turnId};

  const toolName = requiredString(input, "tool_name", 256);
  const callId = requiredString(input, "tool_use_id", 512);
  return {
    event: event === "PreToolUse" ? "tool_before" : "tool_after",
    turn_id: turnId,
    tool: {
      name: toolName,
      call_id: callId,
      input: reducedToolInput(input["tool_input"]),
      ...(event === "PostToolUse" ? {outcome: "unknown" as const} : {}),
    },
  };
}

export function translateCodexHookInput(
  value: unknown,
  options: TranslateCodexHookOptions = {},
): CodexHookTranslation {
  const input = record(value, "input");
  const event = nativeEvent(input);
  const sessionId = requiredString(input, "session_id", 512);
  const cwd = canonicalCwd(requiredString(input, "cwd", 4_096));
  const fields = eventFields(input, event);
  const identity = {
    session_id: sessionId,
    cwd,
    native_event: event,
    event: fields.event,
    ...(fields.turn_id === undefined ? {} : {turn_id: fields.turn_id}),
    ...(fields.trigger === undefined ? {} : {trigger: fields.trigger}),
    ...(fields.tool?.call_id === undefined ? {} : {tool_use_id: fields.tool.call_id}),
  };
  const envelope = parseRuntimeHookEnvelope({
    protocol_version: 1,
    runtime: "codex",
    ...fields,
    invocation_id: invocationId(identity),
    session_id: sessionId,
    native_event: event,
    occurred_at: utcTimestamp(options.now ?? (() => new Date())),
    workspace: {cwd, roots: [cwd]},
  });
  return {native_event: event, envelope};
}

function bounded(value: string, maximum = 4_096): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 3)}...`;
}

function contextOutput(
  event: "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse",
  context: string,
): Record<string, unknown> {
  return {
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: bounded(context),
    },
  };
}

export function renderCodexHookOutput(
  event: CodexHookEventName,
  rawResult: RuntimeHookResult,
): Record<string, unknown> {
  const result = parseRuntimeHookResult(rawResult);
  if (event === "PreToolUse" && result.decision === "deny") {
    const reason = bounded(
      [result.reason ?? `Commons denied the tool call (${result.reason_code ?? "policy_denied"}).`, result.context]
        .filter((part): part is string => Boolean(part))
        .join("\n"),
      2_048,
    );
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  }
  if (
    result.context
    && (event === "SessionStart" || event === "UserPromptSubmit")
  ) {
    return contextOutput(event, result.context);
  }
  if (event === "PreToolUse" && result.context && result.resource !== undefined) {
    return contextOutput(event, result.context);
  }
  if (result.status === "failed" && event !== "SessionEnd") {
    return {
      systemMessage: bounded(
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

export function renderCodexHookFailure(
  rawInput: unknown,
  error: unknown,
): Record<string, unknown> {
  const input = rawInput !== null && typeof rawInput === "object" && !Array.isArray(rawInput)
    ? rawInput as Record<string, unknown>
    : {};
  const event = input["hook_event_name"];
  const code = errorCode(error);
  const message = `Commons runtime hook failed (${code}). Retry coordination before this tool call.`;
  if (event === "PreToolUse") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: message,
      },
    };
  }
  if (event === "SessionStart" || event === "UserPromptSubmit") {
    return contextOutput(event, message);
  }
  return event === "SessionEnd" ? {} : {systemMessage: message};
}
