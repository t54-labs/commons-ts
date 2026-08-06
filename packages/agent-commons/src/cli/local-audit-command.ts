import type {LocalCoordinator} from "../local/index.js";
import {parseIntegerOption, parseOptions} from "./argv.js";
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

export function executeLocalAuditCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(["audit"], "{recent,verify,task,resource} ...");
  const selected = localCommand(
    argv,
    ["recent", "verify", "task", "resource"],
    "audit_cmd",
    commandUsage,
  );

  if (selected.command === "verify") {
    parseOptions(selected.rest, [], localUsage(["audit", "verify"]));
    return {value: coordinator.verifyAudit(), exitCode: 0};
  }

  if (selected.command === "recent") {
    const usage = localUsage(["audit", "recent"], "[--limit LIMIT]");
    const options = parseOptions(selected.rest, [{name: "--limit"}], usage);
    return {
      value: coordinator.auditRecent(
        parseIntegerOption(option(options, "limit"), "--limit", usage, 50),
      ),
      exitCode: 0,
    };
  }

  const usage = localUsage(
    ["audit", selected.command],
    `${selected.command === "task" ? "task_id" : "resource_id"} [--limit LIMIT]`,
  );
  const subject = localPositional(
    selected.rest,
    selected.command === "task" ? "task_id" : "resource_id",
    usage,
  );
  const options = parseOptions(subject.rest, [{name: "--limit"}], usage);
  const limit = parseIntegerOption(option(options, "limit"), "--limit", usage, 100);
  return {
    value:
      selected.command === "task"
        ? coordinator.auditTask(subject.value, limit)
        : coordinator.auditResource(subject.value, limit),
    exitCode: 0,
  };
}
