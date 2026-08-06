import {readFileSync} from "node:fs";
import {CommonsError} from "../contracts/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {parseOptions} from "./argv.js";
import {
  localCommand,
  localPositional,
  localUsage,
} from "./local-command-support.js";
import type {LocalCommandResult} from "./local-command-support.js";

const GUARDED_TASK_STATES = {
  claim: "claimed",
  block: "blocked",
  unblock: "claimed",
  complete: "completed",
  fail: "failed",
  cancel: "cancelled",
} as const;

function option(
  options: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return options[name.replaceAll("-", "_")];
}

function summaryValue(options: Record<string, string | undefined>): string | null {
  const file = option(options, "summary-file");
  if (file !== undefined) {
    try {
      return readFileSync(file, "utf8");
    } catch (error: unknown) {
      throw new CommonsError(`task summary file cannot be read: ${file}`, {
        code: "task_summary_file_unreadable",
        details: {file},
        cause: error,
      });
    }
  }
  return option(options, "summary") || option(options, "reason") || null;
}

export function executeLocalTaskCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(
    ["task"],
    "{create,update,claim,block,unblock,complete,fail,cancel,list,show} ...",
  );
  const selected = localCommand(
    argv,
    ["create", "update", "claim", "block", "unblock", "complete", "fail", "cancel", "list", "show"],
    "task_cmd",
    commandUsage,
  );

  if (selected.command === "create") {
    const usage = localUsage(["task", "create"], "title [--owner OWNER]");
    const title = localPositional(selected.rest, "title", usage);
    const options = parseOptions(title.rest, [{name: "--owner"}], usage);
    return {
      value: coordinator.createTask(title.value, option(options, "owner") ?? null),
      exitCode: 0,
    };
  }

  if (selected.command === "list") {
    parseOptions(selected.rest, [], localUsage(["task", "list"]));
    return {value: coordinator.listTasks(), exitCode: 0};
  }

  if (selected.command === "show") {
    const usage = localUsage(["task", "show"], "task_id");
    const task = localPositional(selected.rest, "task_id", usage);
    parseOptions(task.rest, [], usage);
    return {value: coordinator.showTask(task.value), exitCode: 0};
  }

  const guarded = Object.hasOwn(GUARDED_TASK_STATES, selected.command);
  const usage = localUsage(
    ["task", selected.command],
    guarded
      ? "task_id [--summary SUMMARY] [--summary-file FILE] [--reason REASON]"
      : "task_id [--status STATUS] [--summary SUMMARY] [--summary-file FILE] [--owner OWNER]",
  );
  const task = localPositional(selected.rest, "task_id", usage);
  const options = parseOptions(
    task.rest,
    guarded
      ? [{name: "--summary"}, {name: "--summary-file"}, {name: "--reason"}]
      : [{name: "--status"}, {name: "--summary"}, {name: "--summary-file"}, {name: "--owner"}],
    usage,
  );
  return {
    value: coordinator.updateTask(task.value, {
      status: guarded
        ? GUARDED_TASK_STATES[selected.command as keyof typeof GUARDED_TASK_STATES]
        : (option(options, "status") ?? null),
      summary: summaryValue(options),
      ownerAgentId: guarded ? null : (option(options, "owner") ?? null),
    }),
    exitCode: 0,
  };
}
