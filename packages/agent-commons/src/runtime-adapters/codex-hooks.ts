import {existsSync} from "node:fs";
import {join, resolve} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson, posixShellJoin} from "../core/index.js";
import type {CodexHookEventName} from "./codex-adapter.js";
import type {RuntimeInstallerFaultInjector} from "./runtime-owned-file.js";
import {
  readRuntimeJsonConfig,
  type RuntimeJsonConfigPolicy,
  type RuntimeJsonObject,
  withRuntimeJsonMutation,
  writeRuntimeJsonConfig,
} from "./runtime-json-config.js";

export const CODEX_RUNTIME_HOOK_MARKER = "commons-runtime-codex-v1";

export const CODEX_RUNTIME_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "Stop",
] as const satisfies readonly CodexHookEventName[];

export type CodexRuntimeHookScope = "user" | "project";

export interface CodexRuntimeHookCommands {
  command: string;
  commandWindows: string;
}

export interface CodexRuntimeHookLocation extends CodexRuntimeHookCommands {
  home: string;
  project: string;
  scope: CodexRuntimeHookScope;
  fault_injector?: RuntimeInstallerFaultInjector;
}

export interface CodexRuntimeHookInspection {
  target: "codex";
  scope: CodexRuntimeHookScope;
  path: string;
  configured: boolean;
  up_to_date: boolean;
  owned_handler_count: number;
  missing_events: CodexHookEventName[];
}

export interface CodexRuntimeHookInstallResult extends CodexRuntimeHookInspection {
  ok: true;
  requires_trust: true;
  events: CodexHookEventName[];
}

export interface CodexRuntimeHookUninstallResult extends CodexRuntimeHookInspection {
  ok: true;
  removed_handler_count: number;
}

type JsonObject = RuntimeJsonObject;

const configPolicy: RuntimeJsonConfigPolicy = {
  label: "Codex hooks configuration",
  unsafe_code: "unsafe_codex_hook_destination",
  unreadable_code: "codex_hook_destination_unreadable",
  invalid_code: "codex_hooks_invalid",
  busy_code: "codex_hooks_busy",
  concurrent_code: "codex_hooks_concurrent_change",
  unsafe_message: (path) => `refusing to use unsafe Codex hook destination: ${path}`,
  unreadable_message: (path) => `unable to inspect Codex hook path: ${path}`,
  invalid_json_message: (path) => `invalid Codex hooks JSON: ${path}`,
  non_object_message: (path) => `Codex hooks JSON must contain an object: ${path}`,
};

function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function windowsCommand(argv: readonly string[]): string {
  const script = `& ${argv.map(powershellLiteral).join(" ")}\nexit $LASTEXITCODE\n`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

export function createCodexRuntimeHookCommands(
  nodeExecutable: string,
  cliEntrypoint: string,
): CodexRuntimeHookCommands {
  const argv = [
    nodeExecutable,
    cliEntrypoint,
    "--json",
    "runtime",
    "hook",
    "--target",
    "codex",
    "--managed-by",
    CODEX_RUNTIME_HOOK_MARKER,
  ];
  return {
    command: posixShellJoin(argv),
    commandWindows: windowsCommand(argv),
  };
}

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function hookPath(input: Pick<CodexRuntimeHookLocation, "home" | "project" | "scope">): string {
  const root = input.scope === "user" ? input.home : input.project;
  return join(resolve(root), ".codex", "hooks.json");
}

function isCommonsCodexInvocation(command: string): boolean {
  return /(?:^|\s)--json\s+runtime\s+hook\s+--target\s+codex\s+--managed-by\s+commons-runtime-codex-v1(?:\s|$)/u
    .test(command);
}

function ownedHandler(value: unknown): boolean {
  const handler = object(value);
  return handler?.["type"] === "command"
    && typeof handler["command"] === "string"
    && isCommonsCodexInvocation(handler["command"]);
}

function removeOwnedGroups(value: unknown, event: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new CommonsError(`Codex hook event '${event}' must contain an array`, {
      code: "codex_hooks_invalid",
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
    const handlers = group["hooks"].filter((handler) => !ownedHandler(handler));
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
  event: CodexHookEventName,
  commands: CodexRuntimeHookCommands,
): JsonObject {
  return {
    type: "command",
    command: commands.command,
    commandWindows: commands.commandWindows,
    timeout: event === "SessionEnd" ? 3 : 30,
    ...(new Set<CodexHookEventName>([
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
    ]).has(event)
      ? {additionalContextLimit: 2500}
      : {}),
  };
}

function group(event: CodexHookEventName, commands: CodexRuntimeHookCommands): JsonObject {
  return {
    ...(event === "SessionStart"
      ? {matcher: "startup|resume|clear|compact"}
      : event === "PreCompact" || event === "PostCompact"
        ? {matcher: "manual|auto"}
        : {}),
    hooks: [handler(event, commands)],
  };
}

export function mergeCodexRuntimeHooks(
  current: unknown,
  commands: CodexRuntimeHookCommands,
): JsonObject {
  const root = object(current);
  if (!root) {
    throw new CommonsError("Codex hooks configuration must be an object", {
      code: "codex_hooks_invalid",
    });
  }
  const existingHooks = root["hooks"] === undefined ? {} : object(root["hooks"]);
  if (!existingHooks) {
    throw new CommonsError("Codex hooks configuration 'hooks' must be an object", {
      code: "codex_hooks_invalid",
    });
  }
  const hooks: JsonObject = {};
  for (const [event, groups] of Object.entries(existingHooks)) {
    hooks[event] = removeOwnedGroups(groups, event);
  }
  for (const event of CODEX_RUNTIME_HOOK_EVENTS) {
    const groups = removeOwnedGroups(hooks[event], event);
    hooks[event] = [...groups, group(event, commands)];
  }
  return {...root, hooks};
}

function ownedHandlers(hooks: JsonObject, event: CodexHookEventName): unknown[] {
  return ownedHandlersInGroups(hooks[event]);
}

export function inspectCodexRuntimeHooks(
  input: CodexRuntimeHookLocation,
): CodexRuntimeHookInspection {
  const path = hookPath(input);
  const root = resolve(input.scope === "user" ? input.home : input.project);
  if (!existsSync(path)) {
    return {
      target: "codex",
      scope: input.scope,
      path,
      configured: false,
      up_to_date: false,
      owned_handler_count: 0,
      missing_events: [...CODEX_RUNTIME_HOOK_EVENTS],
    };
  }
  const current = readRuntimeJsonConfig(path, configPolicy, root).value;
  const hooks = object(current["hooks"]) ?? {};
  const missing = CODEX_RUNTIME_HOOK_EVENTS.filter(
    (event) => ownedHandlers(hooks, event).length === 0,
  );
  const count = CODEX_RUNTIME_HOOK_EVENTS.reduce(
    (total, event) => total + ownedHandlers(hooks, event).length,
    0,
  );
  return {
    target: "codex",
    scope: input.scope,
    path,
    configured: count > 0,
    up_to_date: canonicalJson(current) === canonicalJson(mergeCodexRuntimeHooks(current, input)),
    owned_handler_count: count,
    missing_events: missing,
  };
}

export function installCodexRuntimeHooks(
  input: CodexRuntimeHookLocation,
): CodexRuntimeHookInstallResult {
  const path = hookPath(input);
  const root = resolve(input.scope === "user" ? input.home : input.project);
  return withRuntimeJsonMutation(root, path, configPolicy, () => {
    const current = readRuntimeJsonConfig(path, configPolicy);
    const merged = mergeCodexRuntimeHooks(current.value, input);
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
      requires_trust: true,
      events: [...CODEX_RUNTIME_HOOK_EVENTS],
      ...inspectCodexRuntimeHooks(input),
    };
  }, input.fault_injector);
}

export function uninstallCodexRuntimeHooks(
  input: CodexRuntimeHookLocation,
): CodexRuntimeHookUninstallResult {
  const path = hookPath(input);
  if (!existsSync(path)) {
    return {
      ok: true,
      removed_handler_count: 0,
      ...inspectCodexRuntimeHooks(input),
    };
  }
  const root = resolve(input.scope === "user" ? input.home : input.project);
  return withRuntimeJsonMutation(root, path, configPolicy, () => {
    const current = readRuntimeJsonConfig(path, configPolicy);
    const existingHooks = current.value["hooks"] === undefined
      ? {}
      : object(current.value["hooks"]);
    if (!existingHooks) {
      throw new CommonsError("Codex hooks configuration 'hooks' must be an object", {
        code: "codex_hooks_invalid",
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
      ...inspectCodexRuntimeHooks(input),
    };
  }, input.fault_injector);
}
