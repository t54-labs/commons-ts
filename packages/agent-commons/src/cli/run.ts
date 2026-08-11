import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {createFilesystemBoard} from "../board/index.js";
import {createRelayClient} from "../client/index.js";
import {
  createIdentityProfileStore,
  createCommonsPaths,
  createRemoteConfigStore,
  createScopeManager,
} from "../config/index.js";
import type {
  CommonsEnvironment,
  CommonsPaths,
  IdentityProfileStore,
  RemoteConfigStore,
  ScopeManager,
} from "../config/index.js";
import {CommonsError, PolicyDenied, RemotePolicyDenied} from "../contracts/index.js";
import {createLocalCoordinator} from "../local/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {resolveRuntimeIdentity} from "../runtime/index.js";
import {openLocalStore} from "../storage/index.js";
import {CliUsageError, normalizeArgv, parseOptions} from "./argv.js";
import {helpForArgv, normalizeManifestArgv} from "./help.js";
import {isTopLevelCommand, topLevelCommands, topLevelUsage} from "./manifest.js";
import {humanize, serializeJson} from "./output.js";
import {executeLocalArtifactCommand} from "./local-artifact-command.js";
import {executeLocalAuditCommand} from "./local-audit-command.js";
import {executeDoctorCommand} from "./doctor-command.js";
import {executeInstallSkillCommand} from "./install-skill-command.js";
import {executeLocalExportCommand} from "./local-export-command.js";
import {executeLocalDaemonCommand} from "./local-daemon-command.js";
import {executeLocalSystemCommand} from "./local-system-command.js";
import {executeLocalLeaseCommand} from "./local-lease-command.js";
import {executeLocalInboxCommand, executeLocalMessageCommand} from "./local-message-command.js";
import {executeLocalContextCommand} from "./local-context-command.js";
import {executeLocalPlanCommand} from "./local-plan-command.js";
import {executeLocalResourceCommand} from "./local-resource-command.js";
import {executeLocalTaskCommand} from "./local-task-command.js";
import {executeRelayCommand} from "./relay-command.js";
import {executeRemoteCommand} from "./remote-command.js";
import {executeTestCommand} from "./test-command.js";
import {executeRuntimeCommand} from "./runtime-command.js";
import {
  executeDeployCommand,
  executeBrowserCommand,
  executeGuardedRunCommand,
  executeOperationalWrapperCommand,
} from "./guarded-command.js";
import type {GuardedCommandDependencies} from "./guarded-command.js";
import {
  createLocalGuardedCoordination,
  createRelayGuardedCoordination,
} from "./guarded-coordination.js";

export interface CliIo {
  stdout(value: string): void;
  stderr(value: string): void;
}

export interface CliDependencies {
  version: string;
  paths: CommonsPaths;
  identity: IdentityProfileStore;
  remotes: RemoteConfigStore;
  scope: ScopeManager;
  local(paths?: CommonsPaths): {coordinator: LocalCoordinator; close(): void};
}

export interface RunCliOptions {
  io?: CliIo;
  environment?: CommonsEnvironment;
  cwd?: string;
  dependencies?: CliDependencies;
  stdin?: () => Promise<string>;
  signal?: AbortSignal;
}

interface CommandResult {
  value: unknown;
  exitCode: number;
}

const defaultIo: CliIo = {
  stdout: (value) => process.stdout.write(value),
  stderr: (value) => process.stderr.write(value),
};

function packageVersion(): string {
  const path = fileURLToPath(new URL("../../package.json", import.meta.url));
  const payload = JSON.parse(readFileSync(path, "utf8")) as {version?: unknown};
  if (typeof payload.version !== "string" || payload.version.length === 0) {
    throw new CommonsError(`package metadata has no version: ${path}`);
  }
  return payload.version;
}

function createDependencies(options: RunCliOptions): CliDependencies {
  if (options.dependencies) return options.dependencies;
  const environment = options.environment ?? process.env;
  const paths = createCommonsPaths(environment);
  const identity = createIdentityProfileStore({paths, environment});
  const version = packageVersion();
  return {
    version,
    paths,
    identity,
    remotes: createRemoteConfigStore({paths, environment}),
    scope: createScopeManager({paths}),
    local: (localPaths = paths) => {
      const store = openLocalStore({paths: localPaths});
      return {
        coordinator: createLocalCoordinator({
          store,
          identity,
          board: createFilesystemBoard({paths: localPaths}),
          version,
        }),
        close: () => store.close(),
      };
    },
  };
}

function guardedDependencies(
  dependencies: CliDependencies,
  environment: CommonsEnvironment,
  cwd: string,
  signal?: AbortSignal,
): GuardedCommandDependencies {
  return {
    environment,
    cwd,
    coordination: async () => {
      const scope = dependencies.scope.resolve(cwd);
      if (scope.mode === "unknown") {
        throw new CommonsError("Commons scope is unknown for guarded execution", {
          code: "scope_unknown",
          details: {workspace: scope.workspace},
          remediation:
            "Enroll this workspace as local, remote, or disabled before running guarded commands.",
        });
      }
      if (scope.mode === "disabled") {
        throw new CommonsError("Commons is disabled for this workspace", {
          code: "scope_disabled",
          details: {workspace: scope.workspace},
          remediation: "Change the workspace enrollment before using Commons guarded commands.",
        });
      }
      if (scope.mode === "remote") {
        if (!scope.remote || !scope.project) {
          throw new CommonsError("remote scope is missing Relay or project configuration", {
            code: "remote_scope_incomplete",
            details: {workspace: scope.workspace, remote: scope.remote, project: scope.project},
            remediation: "Re-enroll this workspace with both --remote and --project.",
          });
        }
        const client = createRelayClient({
          config: dependencies.remotes,
          remote: scope.remote,
          project: scope.project,
          environment,
          userAgent: `Commons/${dependencies.version}`,
        });
        const monitorClient = createRelayClient({
          config: dependencies.remotes,
          remote: scope.remote,
          project: scope.project,
          environment,
          timeoutMs: 1_000,
          retryDelaysMs: [],
          userAgent: `Commons/${dependencies.version} guarded-monitor`,
        });
        try {
          return createRelayGuardedCoordination(
            client,
            monitorClient,
            client.resolveProject(scope.project),
          );
        } catch (error: unknown) {
          await Promise.all([client.close(), monitorClient.close()]);
          throw error;
        }
      }
      return createLocalGuardedCoordination(dependencies.local());
    },
    ...(signal === undefined ? {} : {signal}),
  };
}

function commandUsage(parts: readonly string[], options = ""): string {
  return `usage: commons ${parts.join(" ")}${options ? ` ${options}` : ""}`;
}

function requiredCommand(
  argv: readonly string[],
  choices: readonly string[],
  destination: string,
  usage: string,
): {command: string; rest: readonly string[]} {
  const command = argv[0];
  if (!command) {
    throw new CliUsageError(`the following arguments are required: ${destination}`, usage);
  }
  if (!choices.includes(command)) {
    const renderedChoices = choices.map((choice) => `'${choice}'`).join(", ");
    throw new CliUsageError(
      `argument ${destination}: invalid choice: '${command}' (choose from ${renderedChoices})`,
      usage,
    );
  }
  return {command, rest: argv.slice(1)};
}

function executeUser(argv: readonly string[], dependencies: CliDependencies): CommandResult {
  const usage = commandUsage(["user"], "{show,set} ...");
  const {command, rest} = requiredCommand(argv, ["show", "set"], "user_cmd", usage);
  if (command === "show") {
    parseOptions(rest, [], commandUsage(["user", "show"]));
    return {value: dependencies.identity.load(), exitCode: 0};
  }
  const options = parseOptions(
    rest,
    [{name: "--name", required: true}],
    commandUsage(["user", "set"], "--name NAME"),
  );
  return {value: dependencies.identity.save(options["name"] ?? ""), exitCode: 0};
}

function executeScope(argv: readonly string[], dependencies: CliDependencies, cwd: string): CommandResult {
  const usage = commandUsage(["scope"], "{resolve,enroll,rule} ...");
  const {command, rest} = requiredCommand(argv, ["resolve", "enroll", "rule"], "scope_cmd", usage);
  if (command === "resolve") {
    const options = parseOptions(
      rest,
      [{name: "--workspace"}],
      commandUsage(["scope", "resolve"], "[--workspace WORKSPACE]"),
    );
    return {value: dependencies.scope.resolve(options["workspace"] ?? cwd), exitCode: 0};
  }
  if (command === "enroll") {
    const options = parseOptions(
      rest,
      [
        {name: "--workspace"},
        {name: "--mode", required: true, choices: ["remote", "local", "disabled"]},
        {name: "--remote"},
        {name: "--project"},
        {name: "--scope"},
      ],
      commandUsage(
        ["scope", "enroll"],
        "[--workspace WORKSPACE] --mode {remote,local,disabled} [--remote REMOTE] [--project PROJECT] [--scope SCOPE]",
      ),
    );
    const mode = options["mode"];
    if (mode !== "remote" && mode !== "local" && mode !== "disabled") {
      throw new CliUsageError("the following arguments are required: --mode", usage);
    }
    return {
      value: dependencies.scope.enroll({
        workspace: options["workspace"] ?? cwd,
        mode,
        ...(options["remote"] === undefined ? {} : {remote: options["remote"]}),
        ...(options["project"] === undefined ? {} : {project: options["project"]}),
        ...(options["scope"] === undefined ? {} : {scope: options["scope"]}),
      }),
      exitCode: 0,
    };
  }

  const ruleUsage = commandUsage(["scope", "rule"], "{add} ...");
  const rule = requiredCommand(rest, ["add"], "scope_rule_cmd", ruleUsage);
  const options = parseOptions(
    rule.rest,
    [
      {name: "--match-path"},
      {name: "--match-git-remote"},
      {name: "--mode", required: true, choices: ["remote", "local", "disabled"]},
      {name: "--remote"},
      {name: "--project"},
      {name: "--scope"},
    ],
    commandUsage(
      ["scope", "rule", "add"],
      "[--match-path MATCH_PATH] [--match-git-remote MATCH_GIT_REMOTE] --mode {remote,local,disabled}",
    ),
  );
  const mode = options["mode"];
  if (mode !== "remote" && mode !== "local" && mode !== "disabled") {
    throw new CliUsageError("the following arguments are required: --mode", ruleUsage);
  }
  return {
    value: dependencies.scope.addRule({
      mode,
      ...(options["match_path"] === undefined ? {} : {matchPath: options["match_path"]}),
      ...(options["match_git_remote"] === undefined
        ? {}
        : {matchGitRemote: options["match_git_remote"]}),
      ...(options["remote"] === undefined ? {} : {remote: options["remote"]}),
      ...(options["project"] === undefined ? {} : {project: options["project"]}),
      ...(options["scope"] === undefined ? {} : {scope: options["scope"]}),
    }),
    exitCode: 0,
  };
}

function positionalArgument(
  argv: readonly string[],
  destination: string,
  usage: string,
): string {
  const value = argv[0];
  if (!value) throw new CliUsageError(`the following arguments are required: ${destination}`, usage);
  if (argv.length > 1) {
    throw new CliUsageError(`unrecognized arguments: ${argv.slice(1).join(" ")}`, usage);
  }
  return value;
}

function executeAgent(
  argv: readonly string[],
  dependencies: CliDependencies,
  environment: CommonsEnvironment,
): CommandResult {
  const usage = commandUsage(["agent"], "{register,heartbeat,list,status,show,unregister} ...");
  const {command, rest} = requiredCommand(
    argv,
    ["register", "heartbeat", "list", "status", "show", "unregister"],
    "agent_cmd",
    usage,
  );
  const withCoordinator = (operation: (coordinator: LocalCoordinator) => CommandResult): CommandResult => {
    const session = dependencies.local();
    try {
      return operation(session.coordinator);
    } finally {
      session.close();
    }
  };
  if (command === "register") {
      const options = parseOptions(
        rest,
        [
          {name: "--runtime"},
          {name: "--workspace"},
          {name: "--name"},
          {name: "--task"},
          {name: "--runtime-version"},
        ],
        commandUsage(
          ["agent", "register"],
          "[--runtime RUNTIME] [--workspace WORKSPACE] [--name NAME] [--task TASK] [--runtime-version RUNTIME_VERSION]",
        ),
      );
      dependencies.identity.require();
      const runtime = resolveRuntimeIdentity(options["runtime"], environment).runtime;
      return withCoordinator((coordinator) => ({
        value: coordinator.registerAgent({
          runtime,
          ...(options["workspace"] === undefined ? {} : {workspace: options["workspace"]}),
          ...(options["name"] === undefined ? {} : {name: options["name"]}),
          ...(options["task"] === undefined ? {} : {task: options["task"]}),
          ...(options["runtime_version"] === undefined
            ? {}
            : {runtimeVersion: options["runtime_version"]}),
        }),
        exitCode: 0,
      }));
  }
  if (command === "heartbeat") {
    const options = parseOptions(
      rest,
      [{name: "--agent", required: true}, {name: "--status"}],
      commandUsage(["agent", "heartbeat"], "--agent AGENT [--status STATUS]"),
    );
    return withCoordinator((coordinator) => ({
      value: coordinator.heartbeatAgent(options["agent"] ?? "", options["status"]),
      exitCode: 0,
    }));
  }
  if (command === "list" || command === "status") {
    parseOptions(rest, [], commandUsage(["agent", command]));
    return withCoordinator((coordinator) => ({value: coordinator.listAgents(), exitCode: 0}));
  }
  if (command === "show") {
    const agentId = positionalArgument(
      rest,
      "agent_id",
      commandUsage(["agent", "show"], "agent_id"),
    );
    return withCoordinator((coordinator) => {
      const agent = coordinator.showAgent(agentId);
      return {value: agent ?? {error: "not found"}, exitCode: agent ? 0 : 1};
    });
  }
  const agentId = positionalArgument(
    rest,
    "agent_id",
    commandUsage(["agent", "unregister"], "agent_id"),
  );
  return withCoordinator((coordinator) => ({
    value: coordinator.unregisterAgent(agentId),
    exitCode: 0,
  }));
}

async function execute(
  argv: readonly string[],
  dependencies: CliDependencies,
  cwd: string,
  environment: CommonsEnvironment,
  io: CliIo,
  jsonRequested: boolean,
  signal?: AbortSignal,
  readStdin?: () => Promise<string>,
): Promise<CommandResult> {
  const command = argv[0];
  if (!command) {
    throw new CliUsageError("the following arguments are required: cmd", topLevelUsage());
  }
  if (command === "-h" || command === "--help") {
    return {value: topLevelUsage(), exitCode: 0};
  }
  if (!isTopLevelCommand(command)) {
    const argparseUnknownOption = (value: string): boolean =>
      value !== "--"
      && value.startsWith("-")
      && !/^-(?:\d+(?:\.\d*)?|\.\d+)$/u.test(value);
    let selected = command;
    if (argparseUnknownOption(command)) {
      const commandIndex = argv.findIndex((value) => !argparseUnknownOption(value));
      if (commandIndex < 0) {
        throw new CliUsageError("the following arguments are required: cmd", topLevelUsage());
      }
      selected = argv[commandIndex] ?? command;
      if (isTopLevelCommand(selected)) {
        throw new CliUsageError(
          `unrecognized arguments: ${argv.slice(0, commandIndex).join(" ")}`,
          topLevelUsage(),
        );
      }
    }
    const choices = topLevelCommands.map((choice) => `'${choice}'`).join(", ");
    throw new CliUsageError(
      `argument cmd: invalid choice: '${selected}' (choose from ${choices})`,
      topLevelUsage(),
    );
  }
  const rest = argv.slice(1);
  if (command === "version") {
    parseOptions(rest, [], commandUsage(["version"]));
    return {value: {version: dependencies.version}, exitCode: 0};
  }
  if (command === "doctor") {
    return executeDoctorCommand(rest, {
      cwd,
      environment,
      identity: dependencies.identity,
      paths: dependencies.paths,
      remotes: dependencies.remotes,
      scope: dependencies.scope,
      version: dependencies.version,
      jsonRequested,
      cliEntrypoint: fileURLToPath(new URL("./commons.js", import.meta.url)),
      local: dependencies.local,
    });
  }
  if (command === "install-skill") {
    return executeInstallSkillCommand(rest, {
      cwd,
      environment,
      paths: dependencies.paths,
      version: dependencies.version,
    });
  }
  if (command === "init" || command === "status" || command === "watch" || command === "board") {
    return executeLocalSystemCommand(command, rest, {
      paths: dependencies.paths,
      local: dependencies.local,
      io,
      jsonRequested,
      ...(signal === undefined ? {} : {signal}),
    });
  }
  if (command === "daemon" || command === "up") {
    return executeLocalDaemonCommand(command, rest, {
      environment,
      paths: dependencies.paths,
      local: dependencies.local,
    });
  }
  if (command === "run") {
    return executeGuardedRunCommand(
      rest,
      guardedDependencies(dependencies, environment, cwd, signal),
    );
  }
  if (command === "deploy") {
    return executeDeployCommand(
      rest,
      guardedDependencies(dependencies, environment, cwd, signal),
    );
  }
  if (command === "db" || command === "git" || command === "server") {
    return executeOperationalWrapperCommand(
      command,
      rest,
      guardedDependencies(dependencies, environment, cwd, signal),
    );
  }
  if (command === "browser") {
    return executeBrowserCommand(
      rest,
      guardedDependencies(dependencies, environment, cwd, signal),
    );
  }
  if (command === "user") return executeUser(rest, dependencies);
  if (command === "scope") return executeScope(rest, dependencies, cwd);
  if (command === "agent") return executeAgent(rest, dependencies, environment);
  if (command === "test") {
    return executeTestCommand(rest, {
      cwd,
      paths: dependencies.paths,
      identity: dependencies.identity,
      local: dependencies.local,
    });
  }
  if (command === "runtime") {
    return executeRuntimeCommand(rest, {
      cwd,
      environment,
      version: dependencies.version,
      paths: dependencies.paths,
      identity: dependencies.identity,
      remotes: dependencies.remotes,
      scope: dependencies.scope,
      local: dependencies.local,
      cliEntrypoint: fileURLToPath(new URL("./commons.js", import.meta.url)),
      nodeExecutable: process.execPath,
      ...(readStdin === undefined ? {} : {readStdin}),
    });
  }
  if (
    command === "inbox" ||
    command === "artifact" ||
    command === "audit" ||
    command === "export" ||
    command === "context" ||
    command === "lease" ||
    command === "msg" ||
    command === "plan" ||
    command === "resource" ||
    command === "task"
  ) {
    const session = dependencies.local();
    try {
      if (command === "inbox") return executeLocalInboxCommand(rest, session.coordinator);
      if (command === "artifact") return executeLocalArtifactCommand(rest, session.coordinator, cwd);
      if (command === "audit") return executeLocalAuditCommand(rest, session.coordinator);
      if (command === "export") return executeLocalExportCommand(rest, session.coordinator);
      if (command === "context") return executeLocalContextCommand(rest, session.coordinator);
      if (command === "lease") return executeLocalLeaseCommand(rest, session.coordinator);
      if (command === "msg") return executeLocalMessageCommand(rest, session.coordinator);
      if (command === "plan") return executeLocalPlanCommand(rest, session.coordinator);
      if (command === "resource") return executeLocalResourceCommand(rest, session.coordinator);
      return executeLocalTaskCommand(rest, session.coordinator);
    } finally {
      session.close();
    }
  }
  if (command === "relay") {
    return executeRelayCommand(rest, {environment, io, paths: dependencies.paths});
  }
  if (command === "remote") {
    return executeRemoteCommand(rest, {
      cwd,
      environment,
      identity: dependencies.identity,
      remotes: dependencies.remotes,
      scope: dependencies.scope,
      version: dependencies.version,
      paths: dependencies.paths,
    });
  }
  throw new CommonsError(`command not implemented in TypeScript yet: ${command}`, {
    code: "command_not_implemented",
    remediation: "Use the Python 0.4.x CLI for this command until its compatibility slice lands.",
  });
}

function commonsErrorPayload(error: CommonsError): Record<string, unknown> {
  return {
    error: error.message,
    error_code: error.code,
    error_source: error.source,
    ...(Object.keys(error.details).length === 0 ? {} : {details: error.details}),
    ...(error.remediation === undefined ? {} : {remediation: error.remediation}),
  };
}

export async function runCli(
  rawArgv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const io = options.io ?? defaultIo;
  const environment = options.environment ?? process.env;
  const {argv, jsonRequested} = normalizeArgv(rawArgv);
  try {
    const help = helpForArgv(argv);
    if (help !== null) {
      io.stdout(help);
      return 0;
    }
    const executionArgv = normalizeManifestArgv(argv);
    const result = await execute(
      executionArgv,
      createDependencies(options),
      options.cwd ?? process.cwd(),
      environment,
      io,
      jsonRequested,
      options.signal,
      options.stdin,
    );
    io.stdout(jsonRequested ? serializeJson(result.value) : humanize(result.value));
    return result.exitCode;
  } catch (error: unknown) {
    if (error instanceof CliUsageError) {
      io.stderr(`${error.usage}\ncommons: error: ${error.message}\n`);
      return 2;
    }
    if (error instanceof PolicyDenied || error instanceof RemotePolicyDenied) {
      io.stdout(jsonRequested ? serializeJson(commonsErrorPayload(error)) : humanize(commonsErrorPayload(error)));
      return 2;
    }
    if (error instanceof CommonsError) {
      io.stdout(jsonRequested ? serializeJson(commonsErrorPayload(error)) : humanize(commonsErrorPayload(error)));
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error ? error.constructor.name : typeof error;
    const payload = {error: name, message};
    io.stdout(jsonRequested ? serializeJson(payload) : humanize(payload));
    return 1;
  }
}
