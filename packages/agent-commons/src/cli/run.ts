import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {createIdentityProfileStore, createCommonsPaths, createScopeManager} from "../config/index.js";
import type {CommonsEnvironment, IdentityProfileStore, ScopeManager} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {CliUsageError, normalizeArgv, parseOptions} from "./argv.js";
import {isTopLevelCommand, topLevelCommands, topLevelUsage} from "./manifest.js";
import {humanize, serializeJson} from "./output.js";

export interface CliIo {
  stdout(value: string): void;
  stderr(value: string): void;
}

export interface CliDependencies {
  version: string;
  identity: IdentityProfileStore;
  scope: ScopeManager;
}

export interface RunCliOptions {
  io?: CliIo;
  environment?: CommonsEnvironment;
  cwd?: string;
  dependencies?: CliDependencies;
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
  return {
    version: packageVersion(),
    identity: createIdentityProfileStore({paths, environment}),
    scope: createScopeManager({paths}),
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

function execute(
  argv: readonly string[],
  dependencies: CliDependencies,
  cwd: string,
): CommandResult {
  const command = argv[0];
  if (!command) {
    throw new CliUsageError("the following arguments are required: cmd", topLevelUsage());
  }
  if (command === "-h" || command === "--help") {
    return {value: topLevelUsage(), exitCode: 0};
  }
  if (!isTopLevelCommand(command)) {
    const choices = topLevelCommands.map((choice) => `'${choice}'`).join(", ");
    throw new CliUsageError(
      `argument cmd: invalid choice: '${command}' (choose from ${choices})`,
      topLevelUsage(),
    );
  }
  const rest = argv.slice(1);
  if (command === "version") {
    parseOptions(rest, [], commandUsage(["version"]));
    return {value: {version: dependencies.version}, exitCode: 0};
  }
  if (command === "user") return executeUser(rest, dependencies);
  if (command === "scope") return executeScope(rest, dependencies, cwd);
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

export function runCli(rawArgv: readonly string[], options: RunCliOptions = {}): number {
  const io = options.io ?? defaultIo;
  const {argv, jsonRequested} = normalizeArgv(rawArgv);
  try {
    const result = execute(argv, createDependencies(options), options.cwd ?? process.cwd());
    io.stdout(jsonRequested ? serializeJson(result.value) : humanize(result.value));
    return result.exitCode;
  } catch (error: unknown) {
    if (error instanceof CliUsageError) {
      io.stderr(`${error.usage}\ncommons: error: ${error.message}\n`);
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
