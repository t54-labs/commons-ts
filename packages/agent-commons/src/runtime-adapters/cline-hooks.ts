import {existsSync} from "node:fs";
import {join, resolve} from "node:path";
import {CommonsError} from "../contracts/index.js";
import type {ClineHookEventName} from "./cline-adapter.js";
import {withRuntimeFileLock} from "./runtime-file-lock.js";
import {
  ensureRuntimeOwnedDirectory,
  inspectRuntimeOwnedDirectory,
  readRuntimeOwnedTextFile,
  recoverRuntimeFileTransaction,
  removeRuntimeOwnedTextFile,
  replaceRuntimeOwnedTextFile,
  type RuntimeInstallerFaultInjector,
  type RuntimeOwnedFilePolicy,
  type RuntimeOwnedTextFile,
} from "./runtime-owned-file.js";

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
  fault_injector?: RuntimeInstallerFaultInjector;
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
const clineFilePolicy: RuntimeOwnedFilePolicy = {
  label: "Cline hook file",
  unsafe_code: "unsafe_cline_hook_destination",
  unreadable_code: "cline_hook_destination_unreadable",
  concurrent_code: "cline_hooks_concurrent_change",
  recovery_code: "cline_hooks_recovery_failed",
  unsupported_code: "cline_hooks_unsupported_filesystem",
  maximum_bytes: maximumFileBytes,
  unsafe_message: (path) => `refusing to use unsafe Cline hook destination: ${path}`,
  unreadable_message: (path) => `unable to inspect Cline hook path: ${path}`,
};

export function createClineRuntimeHookCommand(
  node: string,
  entrypoint: string,
): ClineRuntimeHookCommand {
  const command = {node, entrypoint};
  validateCommand(command);
  return command;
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

function readHook(path: string): RuntimeOwnedTextFile {
  return readRuntimeOwnedTextFile(path, clineFilePolicy);
}

function owned(content: string | null, event?: ClineHookEventName): boolean {
  if (content === null || !content.startsWith(`${markerLine}\n`)) return false;
  const declaredEvent = /^const event = ("(?:[^"\\]|\\.)*");$/mu.exec(content)?.[1];
  if (declaredEvent === undefined) return false;
  let parsedEvent: unknown;
  try {
    parsedEvent = JSON.parse(declaredEvent) as unknown;
  } catch {
    return false;
  }
  if (event !== undefined && parsedEvent !== event) return false;
  return typeof parsedEvent === "string"
    && content.includes('import {spawnSync} from "node:child_process";')
    && content.includes('import {readSync} from "node:fs";')
    && content.includes('const node = ')
    && content.includes('const entrypoint = ')
    && content.includes('    "--json",\n    "runtime",\n    "hook",\n    "--target",\n    "cline",')
    && content.includes(`    ${JSON.stringify(CLINE_RUNTIME_HOOK_MARKER)},`)
    && content.includes('    "--expected-event",\n    event,')
    && content.includes('process.stdout.write(`');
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
  ensureRuntimeOwnedDirectory(root, directory, clineFilePolicy);
  const lockPath = join(directory, ".commons-runtime-cline.lock");
  return withRuntimeFileLock(lockPath, {
    label: "Cline hooks",
    busy_message: "Cline hooks are being changed by another Commons process",
    busy_code: "cline_hooks_busy",
    busy_details: {path: directory},
    busy_remediation: "Wait for the other hook update to finish, then retry.",
    mutex_database: join(directory, ".commons-file-lock-mutex.db"),
    ...(input.fault_injector === undefined ? {} : {fault_injector: input.fault_injector}),
  }, () => {
    recoverRuntimeFileTransaction(root, directory, clineFilePolicy);
    input.fault_injector?.({
      operation: "replace",
      point: "after-lock-acquired",
      path: directory,
    });
    return action();
  });
}

function writeHook(
  root: string,
  path: string,
  content: string,
  previous: RuntimeOwnedTextFile,
  faultInjector?: RuntimeInstallerFaultInjector,
): void {
  replaceRuntimeOwnedTextFile({
    root,
    path,
    content,
    mode: 0o600,
    expected: previous.snapshot,
    policy: clineFilePolicy,
    ...(faultInjector === undefined ? {} : {faultInjector}),
  });
}

function removeOwnedHook(
  root: string,
  path: string,
  previous: RuntimeOwnedTextFile,
  faultInjector?: RuntimeInstallerFaultInjector,
): void {
  removeRuntimeOwnedTextFile({
    root,
    path,
    expected: previous.snapshot,
    policy: clineFilePolicy,
    ...(faultInjector === undefined ? {} : {faultInjector}),
  });
}

export function inspectClineRuntimeHooks(
  input: ClineRuntimeHookLocation,
): ClineRuntimeHookInspection {
  const path = clineRuntimeHooksPath(input);
  const directory = inspectRuntimeOwnedDirectory(hooksRoot(input), path, clineFilePolicy);
  const missing: ClineRuntimeHookEvent[] = [];
  const conflicts: string[] = [];
  const legacyOwnedPaths = directory === null ? [] : omittedScripts(input)
    .filter((script) => owned(readHook(script.path).content, script.event))
    .map((script) => script.path);
  let count = 0;
  let current = 0;
  for (const script of expectedScripts(input)) {
    const file = directory === null
      ? {content: null, snapshot: {state: "absent", digest: "absent"} as const}
      : readHook(script.path);
    if (file.content === null) {
      missing.push(script.event);
      continue;
    }
    if (!owned(file.content, script.event)) {
      conflicts.push(script.path);
      missing.push(script.event);
      continue;
    }
    count += 1;
    if (
      file.content === script.content
      && file.snapshot.state === "present"
      && file.snapshot.mode === 0o600
    ) {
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
    const conflict = snapshots.find(
      (script) => script.previous.content !== null
        && !owned(script.previous.content, script.event),
    );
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
      if (
        script.previous.content === script.content
        && script.previous.snapshot.state === "present"
        && script.previous.snapshot.mode === 0o600
      ) {
        continue;
      }
      writeHook(root, script.path, script.content, script.previous, input.fault_injector);
      installedPaths.push(script.path);
    }
    const removedLegacyPaths: string[] = [];
    for (const script of omittedScripts(input)) {
      const previous = readHook(script.path);
      if (previous.content === null || !owned(previous.content, script.event)) continue;
      removeOwnedHook(root, script.path, previous, input.fault_injector);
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
    const root = hooksRoot(input);
    const removedPaths: string[] = [];
    for (const script of [...expectedScripts(input), ...omittedScripts(input)]) {
      const previous = readHook(script.path);
      if (previous.content === null || !owned(previous.content, script.event)) continue;
      removeOwnedHook(root, script.path, previous, input.fault_injector);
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
