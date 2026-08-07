import {createHash, randomUUID} from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson, posixShellJoin} from "../core/index.js";
import type {CodexHookEventName} from "./codex-adapter.js";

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

type JsonObject = Record<string, unknown>;

interface CodexHookSnapshot {
  digest: string;
  value: JsonObject;
}

const maximumHooksBytes = 1_048_576;
const absentHooksDigest = "absent";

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

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function metadata(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    throw new CommonsError(`unable to inspect Codex hook path: ${path}`, {
      code: "codex_hook_destination_unreadable",
      details: {path},
      cause: error,
    });
  }
}

function unsafe(path: string): never {
  throw new CommonsError(`refusing to use unsafe Codex hook destination: ${path}`, {
    code: "unsafe_codex_hook_destination",
    details: {path},
    remediation:
      "Replace destination symlinks and non-directory components, then retry installation.",
  });
}

function descendantSegments(root: string, path: string): string[] {
  const descendant = relative(resolve(root), resolve(path));
  if (
    descendant === ".."
    || descendant.startsWith(`..${sep}`)
    || isAbsolute(descendant)
  ) {
    unsafe(path);
  }
  return descendant.split(sep).filter(Boolean);
}

function assertRoot(root: string): void {
  const entry = metadata(root);
  if (entry === null || entry.isDirectory()) return;
  if (entry.isSymbolicLink()) {
    try {
      if (statSync(root).isDirectory()) return;
    } catch {
      unsafe(root);
    }
  }
  unsafe(root);
}

function assertDirectoryTree(root: string, path: string): void {
  assertRoot(root);
  let current = resolve(root);
  for (const segment of descendantSegments(root, path)) {
    current = join(current, segment);
    const entry = metadata(current);
    if (entry === null) return;
    if (entry.isSymbolicLink() || !entry.isDirectory()) unsafe(current);
  }
}

function hookPath(input: Pick<CodexRuntimeHookLocation, "home" | "project" | "scope">): string {
  const root = input.scope === "user" ? input.home : input.project;
  return join(resolve(root), ".codex", "hooks.json");
}

function hooksDigest(content: string | null): string {
  return content === null
    ? absentHooksDigest
    : createHash("sha256").update(content).digest("hex");
}

function readHookContent(path: string): string | null {
  const entry = metadata(path);
  if (entry === null) return null;
  if (!entry.isFile() || entry.size > maximumHooksBytes) unsafe(path);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > maximumHooksBytes) unsafe(path);
    return readFileSync(descriptor, "utf8");
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ELOOP") unsafe(path);
    throw error;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function parseHooks(content: string | null, path: string): JsonObject {
  if (content === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error: unknown) {
    throw new CommonsError(`invalid Codex hooks JSON: ${path}`, {
      code: "codex_hooks_invalid",
      details: {path},
      remediation: "Repair the existing hooks.json file before installing Commons hooks.",
      cause: error,
    });
  }
  const root = object(parsed);
  if (!root) {
    throw new CommonsError(`Codex hooks JSON must contain an object: ${path}`, {
      code: "codex_hooks_invalid",
    });
  }
  return root;
}

function readHooks(path: string): CodexHookSnapshot {
  const content = readHookContent(path);
  return {digest: hooksDigest(content), value: parseHooks(content, path)};
}

function withMutationLock<T>(root: string, path: string, action: () => T): T {
  const parent = dirname(path);
  assertDirectoryTree(root, parent);
  mkdirSync(parent, {mode: 0o755, recursive: true});
  assertDirectoryTree(root, parent);
  const lockPath = `${path}.commons.lock`;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      lockPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(descriptor, `${JSON.stringify({pid: process.pid, created_at: new Date().toISOString()})}\n`);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
  } catch (error: unknown) {
    if (descriptor !== null) closeSync(descriptor);
    if (nodeErrorCode(error) === "EEXIST") {
      throw new CommonsError("Codex hooks are being changed by another process", {
        code: "codex_hooks_busy",
        details: {path},
        remediation: "Wait for the other hook update to finish, then retry.",
      });
    }
    throw error;
  }
  try {
    return action();
  } finally {
    const lock = metadata(lockPath);
    if (lock?.isFile()) rmSync(lockPath, {force: true});
  }
}

function ownedHandler(value: unknown): boolean {
  const handler = object(value);
  return typeof handler?.["command"] === "string"
    && handler["command"].includes(`--managed-by ${CODEX_RUNTIME_HOOK_MARKER}`);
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

function writeHooks(
  root: string,
  path: string,
  payload: JsonObject,
  expectedDigest: string,
): void {
  const parent = dirname(path);
  assertDirectoryTree(root, parent);
  mkdirSync(parent, {mode: 0o755, recursive: true});
  assertDirectoryTree(root, parent);
  const current = metadata(path);
  if (current !== null && !current.isFile()) unsafe(path);
  const mode = current === null ? 0o644 : current.mode & 0o777;
  const temporary = join(parent, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(descriptor, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fchmodSync(descriptor, mode);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    assertDirectoryTree(root, parent);
    const destination = metadata(path);
    if (destination !== null && !destination.isFile()) unsafe(path);
    const actualDigest = hooksDigest(readHookContent(path));
    if (actualDigest !== expectedDigest) {
      throw new CommonsError("Codex hooks changed while Commons was preparing an update", {
        code: "codex_hooks_concurrent_change",
        details: {path},
        remediation: "Review the concurrent change and retry the Commons hook command.",
      });
    }
    renameSync(temporary, path);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    rmSync(temporary, {force: true});
  }
}

function ownedHandlers(hooks: JsonObject, event: CodexHookEventName): unknown[] {
  return ownedHandlersInGroups(hooks[event]);
}

export function inspectCodexRuntimeHooks(
  input: CodexRuntimeHookLocation,
): CodexRuntimeHookInspection {
  const path = hookPath(input);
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
  const current = readHooks(path).value;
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
  return withMutationLock(root, path, () => {
    const current = readHooks(path);
    const merged = mergeCodexRuntimeHooks(current.value, input);
    writeHooks(root, path, merged, current.digest);
    return {
      ok: true,
      requires_trust: true,
      events: [...CODEX_RUNTIME_HOOK_EVENTS],
      ...inspectCodexRuntimeHooks(input),
    };
  });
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
  return withMutationLock(root, path, () => {
    const current = readHooks(path);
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
      writeHooks(root, path, {...current.value, hooks}, current.digest);
    }
    return {
      ok: true,
      removed_handler_count: removed,
      ...inspectCodexRuntimeHooks(input),
    };
  });
}
