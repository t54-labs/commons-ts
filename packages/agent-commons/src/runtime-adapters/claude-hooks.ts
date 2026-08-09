import {existsSync} from "node:fs";
import {dirname, join, resolve} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson} from "../core/index.js";
import type {ClaudeHookEventName} from "./claude-adapter.js";
import type {RuntimeInstallerFaultInjector} from "./runtime-owned-file.js";
import {
  readRuntimeJsonConfig,
  type RuntimeJsonConfigPolicy,
  type RuntimeJsonObject,
  withRuntimeJsonMutation,
  writeRuntimeJsonConfig,
} from "./runtime-json-config.js";

export const CLAUDE_RUNTIME_HOOK_MARKER = "commons-runtime-claude-v1";

export const CLAUDE_RUNTIME_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "PostCompact",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "StopFailure",
] as const satisfies readonly ClaudeHookEventName[];

export type ClaudeRuntimeHookScope = "user" | "project";

export interface ClaudeRuntimeHookCommand {
  command: string;
  args: string[];
}

export interface ClaudeRuntimeHookLocation extends ClaudeRuntimeHookCommand {
  config: string;
  project: string;
  scope: ClaudeRuntimeHookScope;
  fault_injector?: RuntimeInstallerFaultInjector;
}

export interface ClaudeRuntimeHookInspection {
  target: "claude-code";
  scope: ClaudeRuntimeHookScope;
  settings_scope: "user" | "local";
  path: string;
  configured: boolean;
  disabled: boolean;
  up_to_date: boolean;
  owned_handler_count: number;
  missing_events: ClaudeHookEventName[];
}

export interface ClaudeRuntimeHookInstallResult extends ClaudeRuntimeHookInspection {
  ok: true;
  requires_trust: boolean;
  events: ClaudeHookEventName[];
}

export interface ClaudeRuntimeHookUninstallResult extends ClaudeRuntimeHookInspection {
  ok: true;
  removed_handler_count: number;
}

export interface ClaudeRuntimeHookDisablement {
  disabled: boolean;
  paths: string[];
}

type JsonObject = RuntimeJsonObject;

const configPolicy: RuntimeJsonConfigPolicy = {
  label: "Claude Code settings",
  unsafe_code: "unsafe_claude_hook_destination",
  unreadable_code: "claude_hook_destination_unreadable",
  invalid_code: "claude_settings_invalid",
  busy_code: "claude_settings_busy",
  concurrent_code: "claude_settings_concurrent_change",
  new_file_mode: 0o600,
};

export function createClaudeRuntimeHookCommand(
  nodeExecutable: string,
  cliEntrypoint: string,
): ClaudeRuntimeHookCommand {
  for (const [field, value] of [
    ["node_executable", nodeExecutable],
    ["cli_entrypoint", cliEntrypoint],
  ] as const) {
    if (value.includes("\0") || /\$\{CLAUDE_/u.test(value)) {
      throw new CommonsError(`unsafe Claude Code hook ${field}`, {
        code: "unsafe_claude_hook_command_path",
        details: {field},
        remediation:
          "Install agent-commons from a path without Claude Code placeholder syntax.",
      });
    }
  }
  return {
    command: nodeExecutable,
    args: [
      cliEntrypoint,
      "--json",
      "runtime",
      "hook",
      "--target",
      "claude-code",
      "--managed-by",
      CLAUDE_RUNTIME_HOOK_MARKER,
    ],
  };
}

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function settingsPath(
  input: Pick<ClaudeRuntimeHookLocation, "config" | "project" | "scope">,
): string {
  return input.scope === "user"
    ? join(resolve(input.config), "settings.json")
    : join(resolve(input.project), ".claude", "settings.local.json");
}

const claudeInvocationArguments = [
  "--json",
  "runtime",
  "hook",
  "--target",
  "claude-code",
  "--managed-by",
  CLAUDE_RUNTIME_HOOK_MARKER,
] as const;

function containsOwnedArgumentShape(values: readonly unknown[]): boolean {
  if (
    typeof values[0] !== "string"
    || values[0].length === 0
    || !claudeInvocationArguments.every((value, index) => values[index + 1] === value)
  ) {
    return false;
  }
  const tail = values.slice(claudeInvocationArguments.length + 1);
  return tail.length === 0
    || (
      tail.length === 2
      && tail[0] === "--expected-event"
      && typeof tail[1] === "string"
      && (CLAUDE_RUNTIME_HOOK_EVENTS as readonly string[]).includes(tail[1])
    );
}

function isCommonsClaudeInvocation(command: string): boolean {
  return /(?:^|\s)--json\s+runtime\s+hook\s+--target\s+claude-code\s+--managed-by\s+commons-runtime-claude-v1(?:\s|$)/u
    .test(command);
}

function ownedHandler(value: unknown): boolean {
  const candidate = object(value);
  if (candidate?.["type"] !== "command") return false;
  const args = candidate["args"];
  if (Array.isArray(args) && containsOwnedArgumentShape(args)) return true;
  return typeof candidate["command"] === "string"
    && isCommonsClaudeInvocation(candidate["command"]);
}

function removeOwnedGroups(value: unknown, event: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new CommonsError(`Claude Code hook event '${event}' must contain an array`, {
      code: "claude_settings_invalid",
      details: {event},
    });
  }
  const groups: unknown[] = [];
  for (const candidate of value) {
    const group = object(candidate);
    if (!group || !Array.isArray(group["hooks"])) {
      groups.push(candidate);
      continue;
    }
    const handlers = group["hooks"].filter((entry) => !ownedHandler(entry));
    if (handlers.length > 0) groups.push({...group, hooks: handlers});
  }
  return groups;
}

function ownedHandlersInGroups(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const entry = object(candidate);
    return Array.isArray(entry?.["hooks"])
      ? entry["hooks"].filter(ownedHandler)
      : [];
  });
}

function handler(
  event: ClaudeHookEventName,
  command: ClaudeRuntimeHookCommand,
): JsonObject {
  return {
    type: "command",
    command: command.command,
    args: [...command.args, "--expected-event", event],
    timeout: 30,
  };
}

function group(event: ClaudeHookEventName, command: ClaudeRuntimeHookCommand): JsonObject {
  return {
    ...(event === "SessionStart"
      ? {matcher: "startup|resume|clear|compact|fork"}
      : event === "PreCompact" || event === "PostCompact"
        ? {matcher: "manual|auto"}
        : {}),
    hooks: [handler(event, command)],
  };
}

export function mergeClaudeRuntimeHooks(
  current: unknown,
  command: ClaudeRuntimeHookCommand,
): JsonObject {
  const root = object(current);
  if (!root) {
    throw new CommonsError("Claude Code settings must be an object", {
      code: "claude_settings_invalid",
    });
  }
  const existingHooks = root["hooks"] === undefined ? {} : object(root["hooks"]);
  if (!existingHooks) {
    throw new CommonsError("Claude Code settings 'hooks' must be an object", {
      code: "claude_settings_invalid",
    });
  }
  const hooks: JsonObject = {};
  for (const [event, groups] of Object.entries(existingHooks)) {
    hooks[event] = removeOwnedGroups(groups, event);
  }
  for (const event of CLAUDE_RUNTIME_HOOK_EVENTS) {
    const groups = removeOwnedGroups(hooks[event], event);
    hooks[event] = [...groups, group(event, command)];
  }
  return {...root, hooks};
}

function ownedHandlers(hooks: JsonObject, event: ClaudeHookEventName): unknown[] {
  return ownedHandlersInGroups(hooks[event]);
}

export function inspectClaudeRuntimeHooks(
  input: ClaudeRuntimeHookLocation,
): ClaudeRuntimeHookInspection {
  const path = settingsPath(input);
  const root = input.scope === "user"
    ? dirname(resolve(input.config))
    : resolve(input.project);
  const settingsScope = input.scope === "user" ? "user" : "local";
  if (!existsSync(path)) {
    return {
      target: "claude-code",
      scope: input.scope,
      settings_scope: settingsScope,
      path,
      configured: false,
      disabled: false,
      up_to_date: false,
      owned_handler_count: 0,
      missing_events: [...CLAUDE_RUNTIME_HOOK_EVENTS],
    };
  }
  const current = readRuntimeJsonConfig(path, configPolicy, root).value;
  const hooks = object(current["hooks"]) ?? {};
  const missing = CLAUDE_RUNTIME_HOOK_EVENTS.filter(
    (event) => ownedHandlers(hooks, event).length === 0,
  );
  const count = CLAUDE_RUNTIME_HOOK_EVENTS.reduce(
    (total, event) => total + ownedHandlers(hooks, event).length,
    0,
  );
  return {
    target: "claude-code",
    scope: input.scope,
    settings_scope: settingsScope,
    path,
    configured: count > 0,
    disabled: current["disableAllHooks"] === true,
    up_to_date: canonicalJson(current) === canonicalJson(mergeClaudeRuntimeHooks(current, input)),
    owned_handler_count: count,
    missing_events: missing,
  };
}

export function inspectClaudeRuntimeHookDisablement(
  input: Pick<ClaudeRuntimeHookLocation, "config" | "project">,
): ClaudeRuntimeHookDisablement {
  const candidates = [
    {
      path: join(resolve(input.project), ".claude", "settings.local.json"),
      root: resolve(input.project),
    },
    {
      path: join(resolve(input.project), ".claude", "settings.json"),
      root: resolve(input.project),
    },
    {
      path: join(resolve(input.config), "settings.json"),
      root: dirname(resolve(input.config)),
    },
  ];
  for (const {path, root} of candidates) {
    if (!existsSync(path)) continue;
    const value = readRuntimeJsonConfig(path, configPolicy, root).value["disableAllHooks"];
    if (typeof value === "boolean") {
      return {disabled: value, paths: value ? [path] : []};
    }
  }
  return {disabled: false, paths: []};
}

export function installClaudeRuntimeHooks(
  input: ClaudeRuntimeHookLocation,
): ClaudeRuntimeHookInstallResult {
  const path = settingsPath(input);
  const root = input.scope === "user"
    ? dirname(resolve(input.config))
    : resolve(input.project);
  return withRuntimeJsonMutation(root, path, configPolicy, () => {
    const current = readRuntimeJsonConfig(path, configPolicy);
    const merged = mergeClaudeRuntimeHooks(current.value, input);
    writeRuntimeJsonConfig(
      root,
      path,
      merged,
      current,
      configPolicy,
      input.fault_injector,
    );
    return {
      ok: true,
      requires_trust: input.scope === "project",
      events: [...CLAUDE_RUNTIME_HOOK_EVENTS],
      ...inspectClaudeRuntimeHooks(input),
    };
  }, input.fault_injector);
}

export function uninstallClaudeRuntimeHooks(
  input: ClaudeRuntimeHookLocation,
): ClaudeRuntimeHookUninstallResult {
  const path = settingsPath(input);
  if (!existsSync(path)) {
    return {
      ok: true,
      removed_handler_count: 0,
      ...inspectClaudeRuntimeHooks(input),
    };
  }
  const root = input.scope === "user"
    ? dirname(resolve(input.config))
    : resolve(input.project);
  return withRuntimeJsonMutation(root, path, configPolicy, () => {
    const current = readRuntimeJsonConfig(path, configPolicy);
    const existingHooks = current.value["hooks"] === undefined
      ? {}
      : object(current.value["hooks"]);
    if (!existingHooks) {
      throw new CommonsError("Claude Code settings 'hooks' must be an object", {
        code: "claude_settings_invalid",
      });
    }
    const hooks: JsonObject = {};
    let removed = 0;
    for (const [event, groups] of Object.entries(existingHooks)) {
      const owned = ownedHandlersInGroups(groups).length;
      const retained = removeOwnedGroups(groups, event);
      removed += owned;
      if (retained.length > 0 || owned === 0) hooks[event] = retained;
    }
    if (removed > 0) {
      writeRuntimeJsonConfig(
        root,
        path,
        {...current.value, hooks},
        current,
        configPolicy,
        input.fault_injector,
      );
    }
    return {
      ok: true,
      removed_handler_count: removed,
      ...inspectClaudeRuntimeHooks(input),
    };
  }, input.fault_injector);
}
