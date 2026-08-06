import {createFilesystemBoard} from "../board/index.js";
import {ensureDefaultCommonsConfig} from "../config/index.js";
import type {CommonsPaths} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {CliUsageError, parseOptions} from "./argv.js";
import {localCommand, localUsage} from "./local-command-support.js";
import type {LocalCommandResult} from "./local-command-support.js";
import {humanize, serializeJson} from "./output.js";

export interface LocalSystemCommandDependencies {
  paths: CommonsPaths;
  local(): {coordinator: LocalCoordinator; close(): void};
  io: {stdout(value: string): void};
  jsonRequested: boolean;
  signal?: AbortSignal;
}

function interval(value: string | undefined, usage: string): number {
  const raw = value ?? "2.0";
  const pythonFloat = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?|nan)$/iu;
  if (!pythonFloat.test(raw.trim())) {
    throw new CliUsageError(`argument --interval: invalid float value: '${raw}'`, usage);
  }
  const normalized = raw.trim().toLowerCase();
  const parsed = normalized.includes("nan")
    ? Number.NaN
    : normalized.includes("inf")
      ? normalized.startsWith("-")
        ? Number.NEGATIVE_INFINITY
        : Number.POSITIVE_INFINITY
      : Number(raw);
  return parsed * 1_000;
}

function withLocal<T>(
  dependencies: LocalSystemCommandDependencies,
  operation: (coordinator: LocalCoordinator) => T,
): T {
  const session = dependencies.local();
  try {
    return operation(session.coordinator);
  } finally {
    session.close();
  }
}

function processWatchSignal(external?: AbortSignal): {
  signal: AbortSignal;
  cleanup(): void;
} {
  if (external) return {signal: external, cleanup: () => undefined};
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  return {
    signal: controller.signal,
    cleanup: () => {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    },
  };
}

async function continuousWatch(
  dependencies: LocalSystemCommandDependencies,
  intervalMs: number,
): Promise<LocalCommandResult> {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new CommonsError("watch interval must be a positive finite number", {
      code: "invalid_watch_interval",
      details: {interval_ms: intervalMs},
    });
  }
  const session = dependencies.local();
  const lifecycle = processWatchSignal(dependencies.signal);
  try {
    for await (const snapshot of session.coordinator.watch({
      intervalMs,
      reconciliationIntervalMs: intervalMs,
      signal: lifecycle.signal,
    })) {
      dependencies.io.stdout("\u001bc");
      dependencies.io.stdout(
        dependencies.jsonRequested ? serializeJson(snapshot.status) : humanize(snapshot.status),
      );
    }
    return {value: {ok: true}, exitCode: 0};
  } finally {
    lifecycle.cleanup();
    session.close();
  }
}

export async function executeLocalSystemCommand(
  command: "board" | "init" | "status" | "watch",
  argv: readonly string[],
  dependencies: LocalSystemCommandDependencies,
): Promise<LocalCommandResult> {
  if (command === "init") {
    parseOptions(argv, [], localUsage(["init"]));
    withLocal(dependencies, () => undefined);
    const config = ensureDefaultCommonsConfig(dependencies.paths);
    return {value: {ok: true, config: config.path}, exitCode: 0};
  }

  if (command === "status") {
    const usage = localUsage(["status"], "[--watch] [--interval INTERVAL]");
    const options = parseOptions(
      argv,
      [{name: "--watch", flag: true}, {name: "--interval"}],
      usage,
    );
    if (options["watch"] === "true") {
      return continuousWatch(dependencies, interval(options["interval"], usage));
    }
    if (options["interval"] !== undefined) interval(options["interval"], usage);
    return {value: withLocal(dependencies, (coordinator) => coordinator.status()), exitCode: 0};
  }

  if (command === "watch") {
    const usage = localUsage(["watch"], "[--once] [--interval INTERVAL]");
    const options = parseOptions(
      argv,
      [{name: "--once", flag: true}, {name: "--interval"}],
      usage,
    );
    if (options["once"] !== "true") {
      return continuousWatch(dependencies, interval(options["interval"], usage));
    }
    interval(options["interval"], usage);
    const session = dependencies.local();
    try {
      const iterator = session.coordinator
        .watch({once: true})
        [Symbol.asyncIterator]();
      const next = await iterator.next();
      if (next.done) throw new CommonsError("local watch ended before producing a status snapshot");
      return {value: next.value.status, exitCode: 0};
    } finally {
      session.close();
    }
  }

  const usage = localUsage(["board"], "{path,sync} ...");
  const selected = localCommand(argv, ["path", "sync"], "board_cmd", usage);
  parseOptions(selected.rest, [], localUsage(["board", selected.command]));
  if (selected.command === "path") {
    return {
      value: {board: createFilesystemBoard({paths: dependencies.paths}).path()},
      exitCode: 0,
    };
  }
  const reconciled = withLocal(dependencies, (coordinator) => coordinator.reconcileBoard());
  return {
    value: {
      ok: true,
      board: reconciled.board,
      agents: reconciled.agents,
      tasks: reconciled.tasks,
      plans: reconciled.plans,
      messages: reconciled.messages,
      leases: reconciled.leases,
    },
    exitCode: 0,
  };
}
