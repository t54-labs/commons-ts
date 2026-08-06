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

function option(
  options: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return options[name.replaceAll("-", "_")];
}

function summaryFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error: unknown) {
    throw new CommonsError(`context summary file cannot be read: ${path}`, {
      code: "context_summary_file_unreadable",
      details: {path},
      cause: error,
    });
  }
}

export function executeLocalContextCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(["context"], "{publish,request,show} ...");
  const selected = localCommand(
    argv,
    ["publish", "request", "show"],
    "context_cmd",
    commandUsage,
  );

  if (selected.command === "publish") {
    const usage = localUsage(
      ["context", "publish"],
      "--task TASK [--summary SUMMARY] [--summary-file FILE] [--agent AGENT]",
    );
    const options = parseOptions(
      selected.rest,
      [
        {name: "--task", required: true},
        {name: "--summary"},
        {name: "--summary-file"},
        {name: "--agent"},
      ],
      usage,
    );
    const file = option(options, "summary-file");
    const summary = file === undefined ? option(options, "summary") : summaryFile(file);
    if (!summary) {
      return {
        value: {error: "context publish requires --summary or --summary-file"},
        exitCode: 2,
      };
    }
    return {
      value: coordinator.publishContext(
        option(options, "task") ?? "",
        summary,
        option(options, "agent") ?? null,
      ),
      exitCode: 0,
    };
  }

  if (selected.command === "request") {
    const usage = localUsage(
      ["context", "request"],
      "recipient [--task TASK] --reason REASON [--sender SENDER]",
    );
    const recipient = localPositional(selected.rest, "recipient", usage);
    const options = parseOptions(
      recipient.rest,
      [
        {name: "--task"},
        {name: "--reason", required: true},
        {name: "--sender"},
      ],
      usage,
    );
    return {
      value: coordinator.requestContext(
        recipient.value.startsWith("@") ? recipient.value.slice(1) : recipient.value,
        option(options, "task") ?? null,
        option(options, "reason") ?? "",
        option(options, "sender") ?? null,
      ),
      exitCode: 0,
    };
  }

  const usage = localUsage(["context", "show"], "[--task TASK]");
  const options = parseOptions(selected.rest, [{name: "--task"}], usage);
  return {value: coordinator.showContext(option(options, "task") ?? null), exitCode: 0};
}
