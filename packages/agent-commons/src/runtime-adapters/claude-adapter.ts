import {createHash} from "node:crypto";
import {realpathSync} from "node:fs";
import {isAbsolute, relative, resolve, sep} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson, utcTimestamp} from "../core/index.js";
import {
  parseRuntimeHookEnvelope,
  parseRuntimeHookResult,
  type RuntimeHookEnvelope,
  type RuntimeHookResult,
} from "./protocol.js";

export type ClaudeHookEventName =
  | "SessionStart"
  | "SessionEnd"
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PreCompact"
  | "PostCompact"
  | "UserPromptSubmit"
  | "SubagentStart"
  | "SubagentStop"
  | "Stop"
  | "StopFailure";

export interface ClaudeHookTranslation {
  native_event: ClaudeHookEventName;
  envelope: RuntimeHookEnvelope;
}

export interface TranslateClaudeHookOptions {
  now?: () => Date;
}

export const CLAUDE_HOOK_EVENT_NAMES = [
  "SessionStart",
  "SessionEnd",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "PostCompact",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "StopFailure",
] as const satisfies readonly ClaudeHookEventName[];

const nativeEvents = new Set<ClaudeHookEventName>(CLAUDE_HOOK_EVENT_NAMES);
const sessionSources = new Set(["startup", "resume", "clear", "compact", "fork"]);
const compactTriggers = new Set(["manual", "auto"]);
const sessionEndReasons = new Set([
  "clear",
  "resume",
  "logout",
  "prompt_input_exit",
  "bypass_permissions_disabled",
  "other",
]);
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
    throw new CommonsError(`Claude Code hook ${label} must be an object`, {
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
    throw new CommonsError(`Claude Code hook ${field} is required`, {
      code: "runtime_hook_invalid",
      details: {field},
    });
  }
  if (candidate.length > maximum) {
    throw new CommonsError(`Claude Code hook ${field} exceeds its size limit`, {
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
  if (value[field] === undefined) return undefined;
  return requiredString(value, field, maximum);
}

function nativeEvent(value: Record<string, unknown>): ClaudeHookEventName {
  const event = requiredString(value, "hook_event_name", 128);
  if (!nativeEvents.has(event as ClaudeHookEventName)) {
    throw new CommonsError(`unsupported Claude Code hook event: ${event}`, {
      code: "runtime_hook_unsupported",
      details: {event},
    });
  }
  return event as ClaudeHookEventName;
}

function canonicalToolPath(value: string, rawCwd: string, cwd: string): string {
  if (!isAbsolute(value)) return value;
  const descendant = relative(resolve(rawCwd), resolve(value));
  if (
    descendant === ""
    || descendant === ".."
    || descendant.startsWith(`..${sep}`)
    || isAbsolute(descendant)
  ) {
    return value;
  }
  return resolve(cwd, descendant);
}

function reducedToolInput(
  value: unknown,
  rawCwd: string,
  cwd: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const reduced: Record<string, unknown> = {};
  for (const key of retainedToolKeys) {
    const candidate = source[key];
    if (typeof candidate === "string") {
      reduced[key] = key === "command" || key === "patch"
        ? candidate
        : canonicalToolPath(candidate, rawCwd, cwd);
    }
  }
  if (Array.isArray(source["paths"])) {
    reduced["paths"] = source["paths"]
      .filter((candidate): candidate is string => typeof candidate === "string")
      .map((candidate) => canonicalToolPath(candidate, rawCwd, cwd))
      .slice(0, 32);
  }
  return reduced;
}

function invocationId(identity: Record<string, unknown>): string {
  const digest = createHash("sha256").update(canonicalJson(identity)).digest("hex");
  return `claude:${digest}`;
}

function canonicalCwd(value: string): string {
  const absolute = resolve(value);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function sessionEndTrigger(reason: string): "clear" | "resume" | "other" {
  if (reason === "clear" || reason === "resume") return reason;
  return "other";
}

function logicalSessionIdentity(
  input: Record<string, unknown>,
  event: ClaudeHookEventName,
  parentSessionId: string,
): {session_id: string; agent_id?: string} {
  const requiresAgent = event === "SubagentStart" || event === "SubagentStop";
  const agentId = requiresAgent
    ? requiredString(input, "agent_id", 512)
    : optionalString(input, "agent_id", 512);
  if (requiresAgent) requiredString(input, "agent_type", 256);
  if (agentId === undefined) return {session_id: parentSessionId};
  const digest = createHash("sha256")
    .update(parentSessionId)
    .update("\0")
    .update(agentId)
    .digest("hex");
  return {session_id: `claude-subagent:${digest}`, agent_id: agentId};
}

function eventFields(
  input: Record<string, unknown>,
  event: ClaudeHookEventName,
  rawCwd: string,
  cwd: string,
): Pick<RuntimeHookEnvelope, "event" | "trigger" | "turn_id" | "tool"> {
  if (event === "SessionStart") {
    const source = requiredString(input, "source", 32);
    if (!sessionSources.has(source)) {
      throw new CommonsError(`unsupported Claude Code SessionStart source: ${source}`, {
        code: "runtime_hook_invalid",
      });
    }
    return {
      event: source === "resume" ? "session_resume" : "session_start",
      trigger: source as "startup" | "resume" | "clear" | "compact" | "fork",
    };
  }
  if (event === "SessionEnd") {
    const reason = requiredString(input, "reason", 64);
    if (!sessionEndReasons.has(reason)) {
      throw new CommonsError(`unsupported Claude Code SessionEnd reason: ${reason}`, {
        code: "runtime_hook_invalid",
      });
    }
    return {event: "session_end", trigger: sessionEndTrigger(reason)};
  }
  if (event === "SubagentStart") {
    return {event: "session_start", trigger: "startup"};
  }
  if (event === "SubagentStop") {
    return {event: "session_end", trigger: "other"};
  }

  const promptId = optionalString(input, "prompt_id", 512);
  if (event === "PreCompact" || event === "PostCompact") {
    const trigger = requiredString(input, "trigger", 32);
    if (!compactTriggers.has(trigger)) {
      throw new CommonsError(`unsupported Claude Code compaction trigger: ${trigger}`, {
        code: "runtime_hook_invalid",
      });
    }
    return {
      event: event === "PreCompact" ? "context_compact_before" : "context_compact_after",
      ...(promptId === undefined ? {} : {turn_id: promptId}),
      trigger: trigger as "manual" | "auto",
    };
  }
  if (event === "UserPromptSubmit") {
    return {event: "prompt_submit", ...(promptId === undefined ? {} : {turn_id: promptId})};
  }
  if (event === "Stop" || event === "StopFailure") {
    return {event: "turn_stop", ...(promptId === undefined ? {} : {turn_id: promptId})};
  }

  const toolName = requiredString(input, "tool_name", 256);
  const callId = requiredString(input, "tool_use_id", 512);
  return {
    event: event === "PreToolUse" ? "tool_before" : "tool_after",
    ...(promptId === undefined ? {} : {turn_id: promptId}),
    tool: {
      name: toolName,
      call_id: callId,
      input: reducedToolInput(input["tool_input"], rawCwd, cwd),
      ...(event === "PostToolUse"
        ? {outcome: "succeeded" as const}
        : event === "PostToolUseFailure"
          ? {outcome: "failed" as const}
          : {}),
    },
  };
}

export function translateClaudeHookInput(
  value: unknown,
  options: TranslateClaudeHookOptions = {},
): ClaudeHookTranslation {
  const input = record(value, "input");
  const event = nativeEvent(input);
  const parentSessionId = requiredString(input, "session_id", 512);
  const sessionIdentity = logicalSessionIdentity(input, event, parentSessionId);
  const rawCwd = requiredString(input, "cwd", 4_096);
  const cwd = canonicalCwd(rawCwd);
  const fields = eventFields(input, event, rawCwd, cwd);
  const identity = {
    parent_session_id: parentSessionId,
    session_id: sessionIdentity.session_id,
    ...(sessionIdentity.agent_id === undefined ? {} : {agent_id: sessionIdentity.agent_id}),
    cwd,
    native_event: event,
    event: fields.event,
    ...(fields.turn_id === undefined ? {} : {prompt_id: fields.turn_id}),
    ...(fields.trigger === undefined ? {} : {trigger: fields.trigger}),
    ...(fields.tool?.call_id === undefined ? {} : {tool_use_id: fields.tool.call_id}),
  };
  const envelope = parseRuntimeHookEnvelope({
    protocol_version: 1,
    runtime: "claude-code",
    ...fields,
    invocation_id: invocationId(identity),
    session_id: sessionIdentity.session_id,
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
  event: "SessionStart" | "UserPromptSubmit" | "SubagentStart" | "PreToolUse",
  context: string,
): Record<string, unknown> {
  return {
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: bounded(context),
    },
  };
}

export function renderClaudeHookOutput(
  event: ClaudeHookEventName,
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
    && (event === "SessionStart" || event === "UserPromptSubmit" || event === "SubagentStart")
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

export function renderClaudeHookFailure(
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
  if (event === "SessionStart" || event === "UserPromptSubmit" || event === "SubagentStart") {
    return contextOutput(event, message);
  }
  return event === "SessionEnd" ? {} : {systemMessage: message};
}
