import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {homedir, hostname} from "node:os";
import {basename, resolve} from "node:path";
import type {
  CommonsEnvironment,
  CommonsPaths,
  IdentityProfileStore,
  RemoteConfigStore,
  ScopeManager,
} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {
  CODEX_RUNTIME_HOOK_MARKER,
  createCodexRuntimeHookCommands,
  createRuntimeLifecycleGateway,
  createRuntimeLifecycleService,
  createRuntimePreflightGateway,
  createRuntimePreflightService,
  createRuntimeSideEffectGateway,
  createRuntimeSideEffectGuard,
  inspectCodexRuntimeHooks,
  installCodexRuntimeHooks,
  openRuntimeHookStateStore,
  renderCodexHookFailure,
  renderCodexHookOutput,
  translateCodexHookInput,
  uninstallCodexRuntimeHooks,
} from "../runtime-adapters/index.js";
import type {
  CodexRuntimeHookCommands,
  CodexRuntimeHookScope,
  RuntimeResourceMappingContext,
  RuntimeSideEffectGuardInput,
} from "../runtime-adapters/index.js";
import {CliUsageError, parseOptions} from "./argv.js";

export const runtimeUsage = "usage: commons runtime {install,status,uninstall,hook} ...";

export interface RuntimeCommandDependencies {
  cwd: string;
  environment: CommonsEnvironment;
  version: string;
  paths: CommonsPaths;
  identity: IdentityProfileStore;
  remotes: RemoteConfigStore;
  scope: ScopeManager;
  local(paths?: CommonsPaths): {coordinator: LocalCoordinator; close(): void};
  readStdin?: () => Promise<string>;
  nodeExecutable?: string;
  cliEntrypoint?: string;
}

interface CommandResult {
  value: unknown;
  exitCode: number;
}

const maximumNativeInputBytes = 1_048_576;

function selectedCommand(argv: readonly string[]): {command: string; rest: readonly string[]} {
  const command = argv[0];
  if (!command) {
    throw new CliUsageError("the following arguments are required: runtime_cmd", runtimeUsage);
  }
  if (!new Set(["install", "status", "uninstall", "hook"]).has(command)) {
    throw new CliUsageError(
      `argument runtime_cmd: invalid choice: '${command}' (choose from 'install', 'status', 'uninstall', 'hook')`,
      runtimeUsage,
    );
  }
  return {command, rest: argv.slice(1)};
}

function configuredHome(environment: CommonsEnvironment): string {
  return resolve(environment["HOME"] ?? environment["USERPROFILE"] ?? homedir());
}

function hookCommands(dependencies: RuntimeCommandDependencies): CodexRuntimeHookCommands {
  const node = dependencies.nodeExecutable ?? process.execPath;
  const entrypoint = dependencies.cliEntrypoint;
  if (!entrypoint) {
    throw new CommonsError("Commons cannot resolve its installed CLI entrypoint", {
      code: "runtime_cli_entrypoint_missing",
      remediation: "Reinstall the agent-commons npm package before installing runtime hooks.",
    });
  }
  return createCodexRuntimeHookCommands(node, entrypoint);
}

function locationOptions(
  command: "install" | "status" | "uninstall",
  argv: readonly string[],
  dependencies: RuntimeCommandDependencies,
): {
  home: string;
  project: string;
  scope: CodexRuntimeHookScope;
  commands: CodexRuntimeHookCommands;
} {
  const usage =
    `usage: commons runtime ${command} [--target {codex}] [--scope {user,project}] `
    + "[--project-dir PROJECT_DIR]";
  const options = parseOptions(
    argv,
    [
      {name: "--target", choices: ["codex"]},
      {name: "--scope", choices: ["user", "project"]},
      {name: "--project-dir"},
    ],
    usage,
  );
  return {
    home: configuredHome(dependencies.environment),
    project: resolve(dependencies.cwd, options["project_dir"] ?? "."),
    scope: (options["scope"] ?? "user") as CodexRuntimeHookScope,
    commands: hookCommands(dependencies),
  };
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  const hintChunks: Buffer[] = [];
  let bytes = 0;
  let hintBytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    const hintRemaining = 8_192 - hintBytes;
    if (hintRemaining > 0) {
      const retained = buffer.subarray(0, hintRemaining);
      hintChunks.push(retained);
      hintBytes += retained.length;
    }
    bytes += buffer.length;
    if (bytes > maximumNativeInputBytes) {
      throw new CommonsError("Codex hook input exceeds the 1 MiB limit", {
        code: "runtime_hook_input_too_large",
        details: {event_hint: eventHint(Buffer.concat(hintChunks).toString("utf8"))},
      });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function eventHint(content: string): "PreToolUse" | "SessionEnd" | null {
  if (/"hook_event_name"\s*:\s*"PreToolUse"/u.test(content)) return "PreToolUse";
  if (/"hook_event_name"\s*:\s*"SessionEnd"/u.test(content)) return "SessionEnd";
  return null;
}

function nativeEventHint(value: unknown, error: unknown): string | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const event = (value as Record<string, unknown>)["hook_event_name"];
    if (typeof event === "string") return event;
  }
  return error instanceof CommonsError && typeof error.details["event_hint"] === "string"
    ? error.details["event_hint"]
    : null;
}

function sessionEndInputFailure(error: unknown): CommonsError {
  const code = error instanceof CommonsError ? error.code : "runtime_hook_failed";
  return new CommonsError(`Commons rejected the advisory SessionEnd input (${code})`, {
    code,
    remediation:
      "No automatic cleanup was attempted. Inspect active leases and use explicit Skill-owned cleanup or fenced release.",
  });
}

function parseNativeInput(content: string): unknown {
  if (Buffer.byteLength(content, "utf8") > maximumNativeInputBytes) {
    throw new CommonsError("Codex hook input exceeds the 1 MiB limit", {
      code: "runtime_hook_input_too_large",
      details: {event_hint: eventHint(content)},
    });
  }
  try {
    return JSON.parse(content);
  } catch (error: unknown) {
    throw new CommonsError("Codex hook input is not valid JSON", {
      code: "runtime_hook_invalid_json",
      cause: error,
    });
  }
}

function workspaceKey(input: RuntimeSideEffectGuardInput): string {
  const root = input.scope.workspace;
  const digest = createHash("sha256").update(root).digest("hex").slice(0, 10);
  return `${input.scope.project ?? input.scope.scope ?? "local"}/${basename(root)}-${digest}`;
}

function gitBranch(workspace: string): string | null {
  const result = spawnSync("git", ["-C", workspace, "branch", "--show-current"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2_000,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim() || null;
}

function deviceKey(): string {
  return `device-${createHash("sha256").update(hostname()).digest("hex").slice(0, 12)}`;
}

function mappingContext(input: RuntimeSideEffectGuardInput): RuntimeResourceMappingContext {
  return {
    workspace_root: input.scope.workspace,
    workspace_key: workspaceKey(input),
    git_branch: gitBranch(input.scope.workspace),
    device_key: deviceKey(),
  };
}

async function executeCodexHook(dependencies: RuntimeCommandDependencies): Promise<CommandResult> {
  let nativeInput: unknown = {};
  try {
    const content = await (dependencies.readStdin ?? readProcessStdin)();
    nativeInput = parseNativeInput(content);
    const translated = translateCodexHookInput(nativeInput);
    if (translated.native_event === "SessionEnd") {
      return {value: {}, exitCode: 0};
    }
    const state = openRuntimeHookStateStore({
      paths: dependencies.paths,
    });
    try {
      const preflight = createRuntimePreflightService({
        state,
        identity: dependencies.identity,
        scope: dependencies.scope,
        gateway: createRuntimePreflightGateway({
          environment: dependencies.environment,
          remotes: dependencies.remotes,
          version: dependencies.version,
          local: () => dependencies.local(),
        }),
        sideEffects: createRuntimeSideEffectGuard({
          state,
          gateway: createRuntimeSideEffectGateway({
            environment: dependencies.environment,
            remotes: dependencies.remotes,
            version: dependencies.version,
            local: () => dependencies.local(),
          }),
          mappingContext,
        }),
        lifecycle: createRuntimeLifecycleService({
          state,
          gateway: createRuntimeLifecycleGateway({
            environment: dependencies.environment,
            remotes: dependencies.remotes,
            version: dependencies.version,
            local: () => dependencies.local(),
          }),
        }),
      });
      const result = await preflight.preflight(translated.envelope);
      return {value: renderCodexHookOutput(translated.native_event, result), exitCode: 0};
    } finally {
      state.close();
    }
  } catch (error: unknown) {
    if (nativeEventHint(nativeInput, error) === "SessionEnd") {
      throw sessionEndInputFailure(error);
    }
    if (
      error instanceof CommonsError
      && error.details["event_hint"] === "PreToolUse"
    ) {
      nativeInput = {hook_event_name: "PreToolUse"};
    }
    return {value: renderCodexHookFailure(nativeInput, error), exitCode: 0};
  }
}

export async function executeRuntimeCommand(
  argv: readonly string[],
  dependencies: RuntimeCommandDependencies,
): Promise<CommandResult> {
  if (argv.includes("-h") || argv.includes("--help")) {
    return {value: runtimeUsage, exitCode: 0};
  }
  const {command, rest} = selectedCommand(argv);
  if (command === "hook") {
    const usage =
      "usage: commons runtime hook [--target {codex}] --managed-by commons-runtime-codex-v1";
    const options = parseOptions(
      rest,
      [
        {name: "--target", choices: ["codex"]},
        {name: "--managed-by", required: true},
      ],
      usage,
    );
    if (options["managed_by"] !== CODEX_RUNTIME_HOOK_MARKER) {
      throw new CliUsageError(
        `argument --managed-by: invalid value: '${options["managed_by"] ?? ""}'`,
        usage,
      );
    }
    return executeCodexHook(dependencies);
  }
  const options = locationOptions(command as "install" | "status" | "uninstall", rest, dependencies);
  const location = {...options, ...options.commands};
  return {
    value: command === "install"
      ? installCodexRuntimeHooks(location)
      : command === "uninstall"
        ? uninstallCodexRuntimeHooks(location)
        : inspectCodexRuntimeHooks(location),
    exitCode: 0,
  };
}
