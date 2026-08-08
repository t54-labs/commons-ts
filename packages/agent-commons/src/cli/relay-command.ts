import type {CommonsEnvironment, CommonsPaths} from "../config/index.js";
import {canonicalJson} from "../core/index.js";
import {createRelayServer} from "../relay/index.js";
import {CliUsageError, parseOptions} from "./argv.js";
import type {CliIo} from "./run.js";

export interface RelayCommandContext {
  environment: CommonsEnvironment;
  io: CliIo;
  paths: CommonsPaths;
}

export interface RelayCommandResult {
  value: unknown;
  exitCode: number;
}

function waitForTerminationSignal(): Promise<void> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

function portNumber(value: string | undefined, usage: string): number {
  const port = Number(value ?? "8766");
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new CliUsageError("argument --port: invalid integer", usage);
  }
  return port;
}

function backupMaximumAge(environment: CommonsEnvironment, usage: string): number | undefined {
  const raw = environment["COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS"];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < 60 || value > 31_536_000) {
    throw new CliUsageError(
      "COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS must be an integer between 60 and 31536000",
      usage,
    );
  }
  return value;
}

export async function executeRelayCommand(
  argv: readonly string[],
  context: RelayCommandContext,
): Promise<RelayCommandResult> {
  const commandUsage = "usage: commons relay {serve} ...";
  const selected = argv[0];
  if (!selected) {
    throw new CliUsageError("the following arguments are required: relay_cmd", commandUsage);
  }
  if (selected !== "serve") {
    throw new CliUsageError(
      `argument relay_cmd: invalid choice: '${selected}' (choose from 'serve')`,
      commandUsage,
    );
  }
  const serveUsage = "usage: commons relay serve [--host HOST] [--port PORT] [--db DB] [--token TOKEN]";
  const options = parseOptions(
    argv.slice(1),
    [{name: "--host"}, {name: "--port"}, {name: "--db"}, {name: "--token"}],
    serveUsage,
  );
  const token = options["token"] ?? context.environment["COMMONS_RELAY_TOKEN"] ?? "";
  const consoleToken = context.environment["COMMONS_CONSOLE_TOKEN"];
  const workspaceId = context.environment["COMMONS_WORKSPACE_ID"];
  const workspaceName = context.environment["COMMONS_WORKSPACE_NAME"];
  const backupMaxAgeSeconds = backupMaximumAge(context.environment, serveUsage);
  const server = createRelayServer({
    paths: context.paths,
    token,
    ...(consoleToken ? {consoleToken} : {}),
    ...(workspaceId === undefined ? {} : {workspaceId}),
    ...(workspaceName === undefined ? {} : {workspaceName}),
    ...(options["db"] === undefined ? {} : {databasePath: options["db"]}),
    ...(backupMaxAgeSeconds === undefined ? {} : {backupMaxAgeSeconds}),
    operationalLog: (record) => context.io.stderr(`${canonicalJson(record)}\n`),
  });
  try {
    const address = await server.listen({
      host: options["host"] ?? "127.0.0.1",
      port: portNumber(options["port"], serveUsage),
    });
    context.io.stdout(`commons relay listening on ${address.url}\n`);
    await waitForTerminationSignal();
    return {value: {ok: true}, exitCode: 0};
  } finally {
    await server.close();
  }
}
