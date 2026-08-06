import type {LocalCoordinator} from "../local/index.js";
import {parseOptions} from "./argv.js";
import {
  localCommand,
  localPositional,
  localUsage,
} from "./local-command-support.js";
import type {LocalCommandResult} from "./local-command-support.js";

export function executeLocalExportCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(["export"], "{task,resource} ...");
  const selected = localCommand(
    argv,
    ["task", "resource"],
    "export_cmd",
    commandUsage,
  );
  const usage = localUsage(
    ["export", selected.command],
    `${selected.command === "task" ? "task_id" : "resource_id"} [--format {markdown}]`,
  );
  const subject = localPositional(
    selected.rest,
    selected.command === "task" ? "task_id" : "resource_id",
    usage,
  );
  parseOptions(
    subject.rest,
    [{name: "--format", choices: ["markdown"]}],
    usage,
  );
  return {
    value:
      selected.command === "task"
        ? coordinator.exportTaskMarkdown(subject.value)
        : coordinator.exportResourceMarkdown(subject.value),
    exitCode: 0,
  };
}
