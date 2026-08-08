import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {homedir, hostname} from "node:os";
import {basename, join, resolve} from "node:path";
import type {
  CommonsEnvironment,
  CommonsPaths,
  IdentityProfileStore,
  RemoteConfigStore,
  ScopeManager,
} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {openRuntimeWakeStore} from "../storage/index.js";
import {
  CLAUDE_HOOK_EVENT_NAMES,
  CLAUDE_RUNTIME_HOOK_MARKER,
  CLINE_HOOK_EVENT_NAMES,
  CLINE_RUNTIME_HOOK_MARKER,
  CODEX_RUNTIME_HOOK_MARKER,
  createClaudeRuntimeHookCommand,
  createClineRuntimeHookCommand,
  createCodexRuntimeHookCommands,
  createRuntimeLifecycleGateway,
  createRuntimeLifecycleService,
  createRuntimeNextTurnService,
  createRuntimePreflightGateway,
  createRuntimePreflightService,
  createRuntimeSideEffectGateway,
  createRuntimeSideEffectGuard,
  inspectClaudeRuntimeHooks,
  inspectClineRuntimeHooks,
  inspectCodexRuntimeHooks,
  installClaudeRuntimeHooks,
  installClineRuntimeHooks,
  installCodexRuntimeHooks,
  openRuntimeHookStateStore,
  renderClaudeHookFailure,
  renderClaudeHookOutput,
  renderClineHookFailure,
  renderClineHookOutput,
  renderCodexHookFailure,
  renderCodexHookOutput,
  translateClaudeHookInput,
  translateClineHookInput,
  translateCodexHookInput,
  uninstallClaudeRuntimeHooks,
  uninstallClineRuntimeHooks,
  uninstallCodexRuntimeHooks,
} from "../runtime-adapters/index.js";
import type {
  ClaudeHookEventName,
  ClineHookEventName,
  CodexRuntimeHookScope,
  RuntimeHookEnvelope,
  RuntimeHookResult,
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

type RuntimeHookTarget = "codex" | "claude-code" | "cline";
type ExpectedNativeEvent = ClaudeHookEventName | ClineHookEventName;

const maximumNativeInputBytes = 1_048_576;
const failClosedInputCodes = new Set([
  "runtime_hook_input_too_large",
  "runtime_hook_invalid_json",
]);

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

function configuredClaudeDirectory(environment: CommonsEnvironment, home: string): string {
  return resolve(environment["CLAUDE_CONFIG_DIR"] ?? join(home, ".claude"));
}

function configuredClineDirectory(environment: CommonsEnvironment, home: string): string {
  return resolve(environment["CLINE_DIR"] ?? join(home, ".cline"));
}

function hookEntrypoints(
  dependencies: RuntimeCommandDependencies,
): {node: string; entrypoint: string} {
  const node = dependencies.nodeExecutable ?? process.execPath;
  const entrypoint = dependencies.cliEntrypoint;
  if (!entrypoint) {
    throw new CommonsError("Commons cannot resolve its installed CLI entrypoint", {
      code: "runtime_cli_entrypoint_missing",
      remediation: "Reinstall the agent-commons npm package before installing runtime hooks.",
    });
  }
  return {node, entrypoint};
}

function locationOptions(
  command: "install" | "status" | "uninstall",
  argv: readonly string[],
  dependencies: RuntimeCommandDependencies,
): {
  target: RuntimeHookTarget;
  home: string;
  project: string;
  scope: CodexRuntimeHookScope;
} {
  const usage =
    `usage: commons runtime ${command} [--target {codex,claude-code,cline}] `
    + "[--scope {user,project}] "
    + "[--project-dir PROJECT_DIR]";
  const options = parseOptions(
    argv,
    [
      {name: "--target", choices: ["codex", "claude-code", "cline"]},
      {name: "--scope", choices: ["user", "project"]},
      {name: "--project-dir"},
    ],
    usage,
  );
  return {
    target: (options["target"] ?? "codex") as RuntimeHookTarget,
    home: configuredHome(dependencies.environment),
    project: resolve(dependencies.cwd, options["project_dir"] ?? "."),
    scope: (options["scope"] ?? "user") as CodexRuntimeHookScope,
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
      throw new CommonsError("Runtime hook input exceeds the 1 MiB limit", {
        code: "runtime_hook_input_too_large",
        details: {event_hint: eventHint(Buffer.concat(hintChunks).toString("utf8"))},
      });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function eventHint(content: string): string | null {
  if (/"hookName"\s*:\s*"tool_call"/u.test(content)) return "tool_call";
  if (/"hook_event_name"\s*:\s*"PreToolUse"/u.test(content)) return "PreToolUse";
  if (/"hook_event_name"\s*:\s*"SessionEnd"/u.test(content)) return "SessionEnd";
  return null;
}

function nativeEventHint(value: unknown, error: unknown): string | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const event = (value as Record<string, unknown>)["hook_event_name"];
    if (typeof event === "string") return event;
    const clineEvent = (value as Record<string, unknown>)["hookName"];
    if (typeof clineEvent === "string") return clineEvent;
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
    throw new CommonsError("Runtime hook input exceeds the 1 MiB limit", {
      code: "runtime_hook_input_too_large",
      details: {event_hint: eventHint(content)},
    });
  }
  try {
    return JSON.parse(content);
  } catch (error: unknown) {
    throw new CommonsError("Runtime hook input is not valid JSON", {
      code: "runtime_hook_invalid_json",
      details: {event_hint: eventHint(content)},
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

async function coordinateRuntimeHook(
  dependencies: RuntimeCommandDependencies,
  envelope: RuntimeHookEnvelope,
): Promise<RuntimeHookResult> {
  const state = openRuntimeHookStateStore({paths: dependencies.paths});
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
      nextTurn: createRuntimeNextTurnService({
        openStore: () => openRuntimeWakeStore({paths: dependencies.paths}),
      }),
    });
    return await preflight.preflight(envelope);
  } finally {
    state.close();
  }
}

async function executeNativeHook(
  dependencies: RuntimeCommandDependencies,
  target: RuntimeHookTarget,
  expectedEvent: ExpectedNativeEvent | null,
): Promise<CommandResult> {
  let nativeInput: unknown = {};
  try {
    const content = await (dependencies.readStdin ?? readProcessStdin)();
    nativeInput = parseNativeInput(content);
    if (target === "codex") {
      const translated = translateCodexHookInput(nativeInput);
      if (translated.native_event === "SessionEnd") return {value: {}, exitCode: 0};
      const result = await coordinateRuntimeHook(dependencies, translated.envelope);
      return {value: renderCodexHookOutput(translated.native_event, result), exitCode: 0};
    }
    if (target === "cline") {
      const translated = translateClineHookInput(nativeInput);
      if (expectedEvent !== null && translated.native_event !== expectedEvent) {
        throw new CommonsError(
          `Cline hook event '${translated.native_event}' does not match '${expectedEvent}'`,
          {
            code: "runtime_hook_event_mismatch",
            details: {expected_event: expectedEvent, observed_event: translated.native_event},
          },
        );
      }
      const result = await coordinateRuntimeHook(dependencies, translated.envelope);
      return {value: renderClineHookOutput(translated.native_event, result), exitCode: 0};
    }
    const translated = translateClaudeHookInput(nativeInput);
    if (expectedEvent !== null && translated.native_event !== expectedEvent) {
      throw new CommonsError(
        `Claude Code hook event '${translated.native_event}' does not match '${expectedEvent}'`,
        {
          code: "runtime_hook_event_mismatch",
          details: {expected_event: expectedEvent, observed_event: translated.native_event},
        },
      );
    }
    if (translated.native_event === "SessionEnd") return {value: {}, exitCode: 0};
    const result = await coordinateRuntimeHook(dependencies, translated.envelope);
    return {value: renderClaudeHookOutput(translated.native_event, result), exitCode: 0};
  } catch (error: unknown) {
    const hint = target !== "codex" && expectedEvent !== null
      ? expectedEvent
      : nativeEventHint(nativeInput, error);
    if (target !== "cline" && hint === "SessionEnd") {
      throw sessionEndInputFailure(error);
    }
    if (
      hint === "PreToolUse" || hint === "tool_call"
      || (error instanceof CommonsError && failClosedInputCodes.has(error.code))
    ) {
      nativeInput = target === "cline"
        ? {hookName: "tool_call"}
        : {hook_event_name: "PreToolUse"};
    } else if (target === "cline" && expectedEvent !== null) {
      nativeInput = {hookName: expectedEvent};
    } else if (target === "claude-code" && expectedEvent !== null) {
      nativeInput = {hook_event_name: expectedEvent};
    }
    return {
      value: target === "codex"
        ? renderCodexHookFailure(nativeInput, error)
        : target === "cline"
          ? renderClineHookFailure(nativeInput, error)
          : renderClaudeHookFailure(nativeInput, error),
      exitCode: 0,
    };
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
      "usage: commons runtime hook [--target {codex,claude-code,cline}] --managed-by MARKER "
      + "[--expected-event EVENT]";
    const options = parseOptions(
      rest,
      [
        {name: "--target", choices: ["codex", "claude-code", "cline"]},
        {name: "--managed-by", required: true},
        {
          name: "--expected-event",
          choices: [...CLAUDE_HOOK_EVENT_NAMES, ...CLINE_HOOK_EVENT_NAMES],
        },
      ],
      usage,
    );
    const target = (options["target"] ?? "codex") as RuntimeHookTarget;
    const expectedMarker = target === "codex"
      ? CODEX_RUNTIME_HOOK_MARKER
      : target === "cline"
        ? CLINE_RUNTIME_HOOK_MARKER
        : CLAUDE_RUNTIME_HOOK_MARKER;
    if (options["managed_by"] !== expectedMarker) {
      throw new CliUsageError(
        `argument --managed-by: invalid value: '${options["managed_by"] ?? ""}'`,
        usage,
      );
    }
    const expectedEvent = options["expected_event"] as ExpectedNativeEvent | undefined;
    if (target !== "codex" && expectedEvent === undefined) {
      throw new CliUsageError("the following arguments are required: --expected-event", usage);
    }
    if (target === "codex" && expectedEvent !== undefined) {
      throw new CliUsageError(
        "argument --expected-event: only valid for targets 'claude-code' and 'cline'",
        usage,
      );
    }
    if (
      target === "claude-code"
      && expectedEvent !== undefined
      && !CLAUDE_HOOK_EVENT_NAMES.includes(expectedEvent as ClaudeHookEventName)
    ) {
      throw new CliUsageError(`argument --expected-event: invalid Claude Code event '${expectedEvent}'`, usage);
    }
    if (
      target === "cline"
      && expectedEvent !== undefined
      && !CLINE_HOOK_EVENT_NAMES.includes(expectedEvent as ClineHookEventName)
    ) {
      throw new CliUsageError(`argument --expected-event: invalid Cline event '${expectedEvent}'`, usage);
    }
    return executeNativeHook(dependencies, target, expectedEvent ?? null);
  }
  const options = locationOptions(command as "install" | "status" | "uninstall", rest, dependencies);
  const entrypoints = hookEntrypoints(dependencies);
  const action = command === "install" ? "install" : command === "uninstall" ? "uninstall" : "status";
  if (options.target === "claude-code") {
    const location = {
      config: configuredClaudeDirectory(dependencies.environment, options.home),
      project: options.project,
      scope: options.scope,
      ...createClaudeRuntimeHookCommand(entrypoints.node, entrypoints.entrypoint),
    };
    return {
      value: action === "install"
        ? installClaudeRuntimeHooks(location)
        : action === "uninstall"
          ? uninstallClaudeRuntimeHooks(location)
          : inspectClaudeRuntimeHooks(location),
      exitCode: 0,
    };
  }
  if (options.target === "cline") {
    const location = {
      cline: configuredClineDirectory(dependencies.environment, options.home),
      project: options.project,
      scope: options.scope,
      ...createClineRuntimeHookCommand(entrypoints.node, entrypoints.entrypoint),
    };
    return {
      value: action === "install"
        ? installClineRuntimeHooks(location)
        : action === "uninstall"
          ? uninstallClineRuntimeHooks(location)
          : inspectClineRuntimeHooks(location),
      exitCode: 0,
    };
  }
  const location = {
    home: options.home,
    project: options.project,
    scope: options.scope,
    ...createCodexRuntimeHookCommands(entrypoints.node, entrypoints.entrypoint),
  };
  return {
    value: action === "install"
      ? installCodexRuntimeHooks(location)
      : action === "uninstall"
        ? uninstallCodexRuntimeHooks(location)
        : inspectCodexRuntimeHooks(location),
    exitCode: 0,
  };
}
