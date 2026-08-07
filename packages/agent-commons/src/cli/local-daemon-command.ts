import {ensureDefaultCommonsConfig} from "../config/index.js";
import type {CommonsEnvironment, CommonsPaths} from "../config/index.js";
import {
  daemonLogs,
  daemonPort,
  daemonStatus,
  runCommonsDaemonUntilSignal,
  startDaemonBackground,
  stopDaemon,
} from "../daemon/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {parseIntegerOption, parseOptions} from "./argv.js";
import {localCommand, localUsage} from "./local-command-support.js";
import type {LocalCommandResult} from "./local-command-support.js";

export interface LocalDaemonCommandDependencies {
  environment: CommonsEnvironment;
  paths: CommonsPaths;
  local(): {coordinator: LocalCoordinator; close(): void};
}

function withLocal<T>(
  dependencies: LocalDaemonCommandDependencies,
  operation: (coordinator: LocalCoordinator) => T,
): T {
  const session = dependencies.local();
  try {
    return operation(session.coordinator);
  } finally {
    session.close();
  }
}

export async function executeLocalDaemonCommand(
  command: "daemon" | "up",
  argv: readonly string[],
  dependencies: LocalDaemonCommandDependencies,
): Promise<LocalCommandResult> {
  if (command === "up") {
    parseOptions(argv, [], localUsage(["up"]));
    withLocal(dependencies, () => undefined);
    ensureDefaultCommonsConfig(dependencies.paths);
    const daemon = await startDaemonBackground(dependencies);
    return {
      value: {
        ok: daemon["ok"] === true,
        daemon,
        status: withLocal(dependencies, (coordinator) => coordinator.status()),
      },
      exitCode: daemon["ok"] === true ? 0 : 2,
    };
  }

  const usage = localUsage(["daemon"], "{status,start,stop,logs} ...");
  const selected = localCommand(argv, ["status", "start", "stop", "logs"], "daemon_cmd", usage);
  if (selected.command === "status") {
    parseOptions(selected.rest, [], localUsage(["daemon", "status"]));
    return {value: await daemonStatus(dependencies), exitCode: 0};
  }
  if (selected.command === "start") {
    const options = parseOptions(
      selected.rest,
      [{name: "--foreground", flag: true}],
      localUsage(["daemon", "start"], "[--foreground]"),
    );
    if (options["foreground"] === "true") {
      await runCommonsDaemonUntilSignal({
        paths: dependencies.paths,
        port: daemonPort(dependencies.environment),
        environment: dependencies.environment,
      });
      return {value: {ok: true}, exitCode: 0};
    }
    const result = await startDaemonBackground(dependencies);
    return {value: result, exitCode: result["ok"] === true ? 0 : 2};
  }
  if (selected.command === "stop") {
    parseOptions(selected.rest, [], localUsage(["daemon", "stop"]));
    const result = await stopDaemon(dependencies);
    return {value: result, exitCode: result["ok"] === true ? 0 : 2};
  }
  const logsUsage = localUsage(["daemon", "logs"], "[--lines LINES]");
  const options = parseOptions(selected.rest, [{name: "--lines"}], logsUsage);
  const lines = parseIntegerOption(options["lines"], "--lines", logsUsage, 100);
  return {value: daemonLogs(dependencies.paths, lines), exitCode: 0};
}
