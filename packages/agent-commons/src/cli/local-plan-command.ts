import {readFileSync} from "node:fs";
import {CommonsError} from "../contracts/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {parseIntegerOption, parseOptions} from "./argv.js";
import {localCommand, localUsage} from "./local-command-support.js";
import type {LocalCommandResult} from "./local-command-support.js";

function option(
  options: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return options[name.replaceAll("-", "_")];
}

function planBody(file: string | undefined): string | null {
  if (file === undefined) return null;
  try {
    return readFileSync(file, "utf8");
  } catch (error: unknown) {
    throw new CommonsError(`plan file cannot be read: ${file}`, {
      code: "plan_file_unreadable",
      details: {file},
      cause: error,
    });
  }
}

export function executeLocalPlanCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(["plan"], "{publish,show,diff} ...");
  const selected = localCommand(argv, ["publish", "show", "diff"], "plan_cmd", commandUsage);

  if (selected.command === "publish") {
    const usage = localUsage(
      ["plan", "publish"],
      "--task TASK [--summary SUMMARY] [--file FILE] [--agent AGENT]",
    );
    const options = parseOptions(
      selected.rest,
      [
        {name: "--task", required: true},
        {name: "--summary"},
        {name: "--file"},
        {name: "--agent"},
      ],
      usage,
    );
    return {
      value: coordinator.publishPlan({
        taskId: option(options, "task") ?? "",
        summary: option(options, "summary") ?? null,
        body: planBody(option(options, "file")),
        createdBy: option(options, "agent") ?? null,
      }),
      exitCode: 0,
    };
  }

  if (selected.command === "show") {
    const usage = localUsage(["plan", "show"], "--task TASK");
    const options = parseOptions(selected.rest, [{name: "--task", required: true}], usage);
    return {value: coordinator.showPlans(option(options, "task") ?? ""), exitCode: 0};
  }

  const usage = localUsage(
    ["plan", "diff"],
    "--task TASK --from FROM_VERSION --to TO_VERSION",
  );
  const options = parseOptions(
    selected.rest,
    [
      {name: "--task", required: true},
      {name: "--from", required: true},
      {name: "--to", required: true},
    ],
    usage,
  );
  return {
    value: coordinator.diffPlans(
      option(options, "task") ?? "",
      parseIntegerOption(option(options, "from"), "--from", usage),
      parseIntegerOption(option(options, "to"), "--to", usage),
    ),
    exitCode: 0,
  };
}
