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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {CommonsError} from "../contracts/index.js";
import type {ClineHookEventName} from "./cline-adapter.js";

export const CLINE_RUNTIME_HOOK_MARKER = "commons-runtime-cline-v1";

export const CLINE_RUNTIME_HOOK_FILES = {
  agent_start: "TaskStart.mjs",
  agent_resume: "TaskResume.mjs",
  tool_call: "PreToolUse.mjs",
  tool_result: "PostToolUse.mjs",
  prompt_submit: "UserPromptSubmit.mjs",
} as const satisfies Partial<Record<ClineHookEventName, string>>;

export const CLINE_RUNTIME_HOOK_EVENTS = Object.keys(
  CLINE_RUNTIME_HOOK_FILES,
) as Array<keyof typeof CLINE_RUNTIME_HOOK_FILES>;

export type ClineRuntimeHookEvent = typeof CLINE_RUNTIME_HOOK_EVENTS[number];
export const CLINE_RUNTIME_PARSED_ONLY_EVENTS = [
  "agent_abort",
  "agent_end",
  "agent_error",
  "pre_compact",
  "session_shutdown",
] as const satisfies readonly ClineHookEventName[];

const omittedHookFiles = {
  agent_abort: "TaskCancel.mjs",
  agent_end: "TaskComplete.mjs",
  agent_error: "TaskError.mjs",
  session_shutdown: "SessionShutdown.mjs",
} as const;
export type ClineRuntimeHookScope = "user" | "project";

export interface ClineRuntimeHookCommand {
  node: string;
  entrypoint: string;
}

export interface ClineRuntimeHookLocation extends ClineRuntimeHookCommand {
  cline: string;
  project: string;
  scope: ClineRuntimeHookScope;
}

export interface ClineRuntimeHookInspection {
  target: "cline";
  scope: ClineRuntimeHookScope;
  path: string;
  configured: boolean;
  up_to_date: boolean;
  owned_handler_count: number;
  missing_events: ClineRuntimeHookEvent[];
  conflicting_paths: string[];
  legacy_owned_paths: string[];
  blocking_events: ClineRuntimeHookEvent[];
  detached_events: ClineRuntimeHookEvent[];
  parsed_only_events: ClineHookEventName[];
  unavailable_file_events: ClineHookEventName[];
  omitted_terminal_events: ClineHookEventName[];
  host_failure_policy: "fail-open";
}

export interface ClineRuntimeHookInstallResult extends ClineRuntimeHookInspection {
  ok: true;
  installed_paths: string[];
  removed_legacy_paths: string[];
  requires_restart: true;
  requires_trust: boolean;
}

export interface ClineRuntimeHookUninstallResult extends ClineRuntimeHookInspection {
  ok: true;
  removed_handler_count: number;
  removed_paths: string[];
  requires_restart: true;
}

const markerLine = `// Managed by agent-commons: ${CLINE_RUNTIME_HOOK_MARKER}`;
const maximumFileBytes = 1_048_576;

export function createClineRuntimeHookCommand(
  node: string,
  entrypoint: string,
): ClineRuntimeHookCommand {
  const command = {node, entrypoint};
  validateCommand(command);
  return command;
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
    throw new CommonsError(`unable to inspect Cline hook path: ${path}`, {
      code: "cline_hook_destination_unreadable",
      details: {path},
      cause: error,
    });
  }
}

function unsafe(path: string): never {
  throw new CommonsError(`refusing to use unsafe Cline hook destination: ${path}`, {
    code: "unsafe_cline_hook_destination",
    details: {path},
    remediation: "Replace destination symlinks and non-directory components, then retry.",
  });
}

function descendantSegments(root: string, path: string): string[] {
  const descendant = relative(resolve(root), resolve(path));
  if (descendant === ".." || descendant.startsWith(`..${sep}`) || isAbsolute(descendant)) {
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

function hooksRoot(input: ClineRuntimeHookLocation): string {
  return input.scope === "user" ? resolve(input.cline) : resolve(input.project);
}

export function clineRuntimeHooksPath(
  input: Pick<ClineRuntimeHookLocation, "cline" | "project" | "scope">,
): string {
  return input.scope === "user"
    ? join(resolve(input.cline), "hooks")
    : join(resolve(input.project), ".cline", "hooks");
}

function checksum(content: string | null): string {
  return content === null ? "absent" : createHash("sha256").update(content).digest("hex");
}

function readHook(path: string): string | null {
  const entry = metadata(path);
  if (entry === null) return null;
  if (!entry.isFile() || entry.size > maximumFileBytes) unsafe(path);
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error: unknown) {
    throw new CommonsError(`unable to read Cline hook file: ${path}`, {
      code: "cline_hook_destination_unreadable",
      details: {path},
      cause: error,
    });
  }
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > maximumFileBytes) unsafe(path);
    return readFileSync(descriptor, "utf8");
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    throw new CommonsError(`unable to read Cline hook file: ${path}`, {
      code: "cline_hook_destination_unreadable",
      details: {path},
      cause: error,
    });
  } finally {
    closeSync(descriptor);
  }
}

function owned(content: string | null): boolean {
  return content?.startsWith(`${markerLine}\n`) ?? false;
}

function validateCommand(input: ClineRuntimeHookCommand): void {
  for (const [field, value] of [
    ["node", input.node],
    ["entrypoint", input.entrypoint],
  ] as const) {
    if (!value.trim() || value.includes("\0")) {
      throw new CommonsError(`unsafe Cline hook ${field}`, {
        code: "unsafe_cline_hook_command_path",
        details: {field},
        remediation: "Reinstall agent-commons from a regular absolute path.",
      });
    }
  }
}

export function createClineRuntimeHookScript(
  input: ClineRuntimeHookCommand,
  event: ClineRuntimeHookEvent,
): string {
  validateCommand(input);
  return `${markerLine}
import {spawnSync} from "node:child_process";
import {readSync} from "node:fs";

const event = ${JSON.stringify(event)};
const node = ${JSON.stringify(input.node)};
const entrypoint = ${JSON.stringify(input.entrypoint)};
const maximumInputBytes = 1024 * 1024;
const readBuffer = Buffer.allocUnsafe(64 * 1024);
const chunks = [];
let inputBytes = 0;
let oversized = false;
for (;;) {
  const count = readSync(0, readBuffer, 0, readBuffer.length, null);
  if (count === 0) break;
  inputBytes += count;
  if (inputBytes <= maximumInputBytes) chunks.push(Buffer.from(readBuffer.subarray(0, count)));
  else oversized = true;
}

const failedOutput = (message) => JSON.stringify(event === "tool_call"
  ? {cancel: true, contextModification: message, errorMessage: message}
  : {errorMessage: message});
let output = "";
if (oversized) {
  output = failedOutput("Commons Cline hook input exceeded its 1 MiB limit. Retry before this tool call.");
} else {
  const child = spawnSync(node, [
    entrypoint,
    "--json",
    "runtime",
    "hook",
    "--target",
    "cline",
    "--managed-by",
    ${JSON.stringify(CLINE_RUNTIME_HOOK_MARKER)},
    "--expected-event",
    event,
  ], {
    encoding: "utf8",
    env: {...process.env, COMMONS_AGENT_RUNTIME: "cline"},
    input: Buffer.concat(chunks),
    maxBuffer: 2 * 1024 * 1024,
    timeout: 110_000,
    windowsHide: true,
  });

  output = typeof child.stdout === "string" ? child.stdout.trim() : "";
  let valid = child.error === undefined && child.status === 0 && output.length > 0;
  if (valid) {
    try {
      const parsed = JSON.parse(output);
      valid = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    output = failedOutput("Commons Cline hook failed before coordination completed. Retry before this tool call.");
  }
}
process.stdout.write(\`${"${output}"}\\n\`);
`;
}

function expectedScripts(input: ClineRuntimeHookLocation): Array<{
  event: ClineRuntimeHookEvent;
  path: string;
  content: string;
}> {
  const directory = clineRuntimeHooksPath(input);
  return CLINE_RUNTIME_HOOK_EVENTS.map((event) => ({
    event,
    path: join(directory, CLINE_RUNTIME_HOOK_FILES[event]),
    content: createClineRuntimeHookScript(input, event),
  }));
}

function omittedScripts(input: ClineRuntimeHookLocation): Array<{
  event: keyof typeof omittedHookFiles;
  path: string;
}> {
  const directory = clineRuntimeHooksPath(input);
  return Object.entries(omittedHookFiles).map(([event, file]) => ({
    event: event as keyof typeof omittedHookFiles,
    path: join(directory, file),
  }));
}

function withMutation<T>(input: ClineRuntimeHookLocation, action: () => T): T {
  const root = hooksRoot(input);
  const directory = clineRuntimeHooksPath(input);
  assertDirectoryTree(root, directory);
  mkdirSync(directory, {mode: 0o755, recursive: true});
  assertDirectoryTree(root, directory);
  const lockPath = join(directory, ".commons-runtime-cline.lock");
  let descriptor: number | null = null;
  try {
    try {
      descriptor = openSync(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } catch (error: unknown) {
      if (nodeErrorCode(error) === "EEXIST") {
        throw new CommonsError("Cline hooks are being changed by another Commons process", {
          code: "cline_hooks_busy",
          details: {path: directory},
          remediation: "Wait for the other hook update to finish, then retry.",
        });
      }
      throw error;
    }
    writeFileSync(
      descriptor,
      `${JSON.stringify({pid: process.pid, created_at: new Date().toISOString()})}\n`,
    );
    fsyncSync(descriptor);
    return action();
  } finally {
    if (descriptor !== null) {
      try {
        const lockIdentity = fstatSync(descriptor);
        const current = metadata(lockPath);
        if (
          current?.isFile()
          && current.dev === lockIdentity.dev
          && current.ino === lockIdentity.ino
        ) {
          unlinkSync(lockPath);
        }
      } finally {
        closeSync(descriptor);
      }
    }
  }
}

function writeHook(root: string, path: string, content: string, expectedDigest: string): void {
  const parent = dirname(path);
  assertDirectoryTree(root, parent);
  const current = metadata(path);
  if (current !== null && !current.isFile()) unsafe(path);
  const temporary = join(parent, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(descriptor, content, "utf8");
    fchmodSync(descriptor, 0o600);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    assertDirectoryTree(root, parent);
    if (checksum(readHook(path)) !== expectedDigest) {
      throw new CommonsError("Cline hook changed while Commons was preparing an update", {
        code: "cline_hooks_concurrent_change",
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

function removeOwnedHook(path: string, content: string): void {
  if (checksum(readHook(path)) !== checksum(content)) {
    throw new CommonsError("Cline hook changed while Commons was preparing removal", {
      code: "cline_hooks_concurrent_change",
      details: {path},
      remediation: "Review the concurrent change and retry the Commons hook command.",
    });
  }
  unlinkSync(path);
}

export function inspectClineRuntimeHooks(
  input: ClineRuntimeHookLocation,
): ClineRuntimeHookInspection {
  const path = clineRuntimeHooksPath(input);
  assertDirectoryTree(hooksRoot(input), path);
  const missing: ClineRuntimeHookEvent[] = [];
  const conflicts: string[] = [];
  const legacyOwnedPaths = omittedScripts(input)
    .filter((script) => owned(readHook(script.path)))
    .map((script) => script.path);
  let count = 0;
  let current = 0;
  for (const script of expectedScripts(input)) {
    const entry = metadata(script.path);
    const content = readHook(script.path);
    if (content === null) {
      missing.push(script.event);
      continue;
    }
    if (!owned(content)) {
      conflicts.push(script.path);
      missing.push(script.event);
      continue;
    }
    count += 1;
    if (content === script.content && entry !== null && (entry.mode & 0o777) === 0o600) {
      current += 1;
    }
    else missing.push(script.event);
  }
  return {
    target: "cline",
    scope: input.scope,
    path,
    configured: count + legacyOwnedPaths.length > 0,
    up_to_date:
      current === CLINE_RUNTIME_HOOK_EVENTS.length
      && conflicts.length === 0
      && legacyOwnedPaths.length === 0,
    owned_handler_count: count + legacyOwnedPaths.length,
    missing_events: missing,
    conflicting_paths: conflicts,
    legacy_owned_paths: legacyOwnedPaths,
    blocking_events: ["tool_call"],
    detached_events: CLINE_RUNTIME_HOOK_EVENTS.filter((event) => event !== "tool_call"),
    parsed_only_events: [...CLINE_RUNTIME_PARSED_ONLY_EVENTS],
    unavailable_file_events: ["pre_compact"],
    omitted_terminal_events: [
      "agent_abort",
      "agent_end",
      "agent_error",
      "session_shutdown",
    ],
    host_failure_policy: "fail-open",
  };
}

export function installClineRuntimeHooks(
  input: ClineRuntimeHookLocation,
): ClineRuntimeHookInstallResult {
  const root = hooksRoot(input);
  return withMutation(input, () => {
    const scripts = expectedScripts(input);
    const snapshots = scripts.map((script) => ({...script, previous: readHook(script.path)}));
    const conflict = snapshots.find((script) => script.previous !== null && !owned(script.previous));
    if (conflict) {
      throw new CommonsError(`Cline hook file is already owned by another integration: ${conflict.path}`, {
        code: "cline_hook_collision",
        details: {path: conflict.path, event: conflict.event},
        remediation:
          "Keep the existing hook and install Commons at the other scope, or move the integration to another supported extension before retrying.",
      });
    }
    const installedPaths: string[] = [];
    for (const script of snapshots) {
      const mode = metadata(script.path)?.mode;
      if (script.previous === script.content && mode !== undefined && (mode & 0o777) === 0o600) {
        continue;
      }
      writeHook(root, script.path, script.content, checksum(script.previous));
      installedPaths.push(script.path);
    }
    const removedLegacyPaths: string[] = [];
    for (const script of omittedScripts(input)) {
      const content = readHook(script.path);
      if (content === null || !owned(content)) continue;
      removeOwnedHook(script.path, content);
      removedLegacyPaths.push(script.path);
    }
    return {
      ok: true,
      installed_paths: installedPaths,
      removed_legacy_paths: removedLegacyPaths,
      requires_restart: true,
      requires_trust: input.scope === "project",
      ...inspectClineRuntimeHooks(input),
    };
  });
}

export function uninstallClineRuntimeHooks(
  input: ClineRuntimeHookLocation,
): ClineRuntimeHookUninstallResult {
  if (!existsSync(clineRuntimeHooksPath(input))) {
    return {
      ok: true,
      removed_handler_count: 0,
      removed_paths: [],
      requires_restart: true,
      ...inspectClineRuntimeHooks(input),
    };
  }
  return withMutation(input, () => {
    const removedPaths: string[] = [];
    for (const script of [...expectedScripts(input), ...omittedScripts(input)]) {
      const content = readHook(script.path);
      if (content === null || !owned(content)) continue;
      removeOwnedHook(script.path, content);
      removedPaths.push(script.path);
    }
    return {
      ok: true,
      removed_handler_count: removedPaths.length,
      removed_paths: removedPaths,
      requires_restart: true,
      ...inspectClineRuntimeHooks(input),
    };
  });
}
