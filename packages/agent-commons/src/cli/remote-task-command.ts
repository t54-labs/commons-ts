import type {RelayTaskPayload, RelayTaskStatus} from "../contracts/index.js";
import {RELAY_TASK_STATUSES} from "../contracts/index.js";
import {CliUsageError, parseIntegerOption, parseOptions} from "./argv.js";
import {
  remoteCommand as command,
  remoteOption as option,
  remoteUsage as usage,
  scopedProject,
  withRemoteClient as withClient,
} from "./remote-support.js";
import type {RemoteCommandContext, RemoteCommandResult} from "./remote-support.js";

interface RepeatedOptionResult {
  argv: string[];
  supplied: boolean;
  values: string[];
}

function repeatedOption(
  argv: readonly string[],
  name: string,
  commandUsage: string,
): RepeatedOptionResult {
  const rest: string[] = [];
  const values: string[] = [];
  let supplied = false;
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === undefined) continue;
    if (item === name) {
      supplied = true;
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new CliUsageError(`argument ${name}: expected one argument`, commandUsage);
      }
      values.push(value);
      index += 1;
      continue;
    }
    if (item.startsWith(`${name}=`)) {
      supplied = true;
      values.push(item.slice(name.length + 1));
      continue;
    }
    rest.push(item);
  }
  return {argv: rest, supplied, values};
}

function remoteAndProject(
  options: Record<string, string | undefined>,
  context: RemoteCommandContext,
): {remote: string; project: string | undefined} {
  const remote = option(options, "remote") ?? "default";
  return {remote, project: option(options, "project") ?? scopedProject(context, remote)};
}

function optionalInteger(
  options: Record<string, string | undefined>,
  name: string,
  commandUsage: string,
): number | undefined {
  const value = option(options, name);
  return value === undefined ? undefined : parseIntegerOption(value, `--${name}`, commandUsage);
}

function commonDefinitions() {
  return [
    {name: "--remote"},
    {name: "--project"},
    {name: "--owner"},
    {name: "--summary"},
    {name: "--status", choices: RELAY_TASK_STATUSES},
    {name: "--current-step"},
    {name: "--next-step"},
    {name: "--blocked-reason"},
    {name: "--progress"},
  ] as const;
}

export async function executeRemoteTaskCommand(
  argv: readonly string[],
  context: RemoteCommandContext,
): Promise<RemoteCommandResult> {
  const commandUsage = usage(["remote", "task"], "{create,update,list,show} ...");
  const selected = command(
    argv,
    ["create", "update", "list", "show"],
    "remote_task_cmd",
    commandUsage,
  );
  if (selected.command === "create") {
    const title = selected.rest[0];
    const createUsage = usage(
      ["remote", "task", "create"],
      "title [--remote REMOTE] [--project PROJECT] [--owner OWNER] [--summary SUMMARY] [--status STATUS] [--current-step STEP] [--next-step STEP] [--blocked-reason REASON] [--progress PERCENT] [--blocked-by TASK]",
    );
    if (!title || title.startsWith("--")) {
      throw new CliUsageError("the following arguments are required: title", createUsage);
    }
    const blockedBy = repeatedOption(selected.rest.slice(1), "--blocked-by", createUsage);
    const options = parseOptions(blockedBy.argv, commonDefinitions(), createUsage);
    const progress = optionalInteger(options, "progress", createUsage);
    const location = remoteAndProject(options, context);
    const payload: RelayTaskPayload = {
      title,
      status: (option(options, "status") ?? "in_progress") as RelayTaskStatus,
      blocked_by: blockedBy.values,
      ...(option(options, "owner") === undefined
        ? {}
        : {owner_agent_id: option(options, "owner")}),
      ...(option(options, "summary") === undefined
        ? {}
        : {summary: option(options, "summary")}),
      ...(option(options, "current-step") === undefined
        ? {}
        : {current_step: option(options, "current-step")}),
      ...(option(options, "next-step") === undefined
        ? {}
        : {next_step: option(options, "next-step")}),
      ...(option(options, "blocked-reason") === undefined
        ? {}
        : {blocked_reason: option(options, "blocked-reason")}),
      ...(progress === undefined ? {} : {progress_percent: progress}),
    };
    return {
      value: await withClient(context, location.remote, location.project, async (client) =>
        client.createTask(payload, location.project),
      ),
      exitCode: 0,
    };
  }

  if (selected.command === "update") {
    const taskId = selected.rest[0];
    const updateUsage = usage(
      ["remote", "task", "update"],
      "task_id [--remote REMOTE] [--project PROJECT] [--owner OWNER] [--summary SUMMARY] [--status STATUS] [--current-step STEP] [--next-step STEP] [--blocked-reason REASON] [--progress PERCENT] [--blocked-by TASK] [--expected-version VERSION]",
    );
    if (!taskId || taskId.startsWith("--")) {
      throw new CliUsageError("the following arguments are required: task_id", updateUsage);
    }
    const blockedBy = repeatedOption(selected.rest.slice(1), "--blocked-by", updateUsage);
    const options = parseOptions(
      blockedBy.argv,
      [...commonDefinitions(), {name: "--expected-version"}],
      updateUsage,
    );
    const progress = optionalInteger(options, "progress", updateUsage);
    const expectedVersion = optionalInteger(options, "expected-version", updateUsage);
    const payload: Record<string, unknown> = {};
    for (const [optionName, field] of [
      ["owner", "owner_agent_id"],
      ["summary", "summary"],
      ["status", "status"],
      ["current-step", "current_step"],
      ["next-step", "next_step"],
      ["blocked-reason", "blocked_reason"],
    ] as const) {
      const value = option(options, optionName);
      if (value !== undefined) payload[field] = value;
    }
    if (progress !== undefined) payload["progress_percent"] = progress;
    if (expectedVersion !== undefined) payload["expected_version"] = expectedVersion;
    if (blockedBy.supplied) payload["blocked_by"] = blockedBy.values;
    const location = remoteAndProject(options, context);
    return {
      value: await withClient(context, location.remote, location.project, async (client) =>
        client.updateTask(taskId, payload, location.project),
      ),
      exitCode: 0,
    };
  }

  if (selected.command === "list") {
    const listUsage = usage(
      ["remote", "task", "list"],
      "[--remote REMOTE] [--project PROJECT] [--status STATUS] [--owner OWNER] [--limit LIMIT]",
    );
    const options = parseOptions(
      selected.rest,
      [
        {name: "--remote"},
        {name: "--project"},
        {name: "--status", choices: RELAY_TASK_STATUSES},
        {name: "--owner"},
        {name: "--limit"},
      ],
      listUsage,
    );
    const limit = optionalInteger(options, "limit", listUsage) ?? 100;
    const location = remoteAndProject(options, context);
    const status = option(options, "status");
    const ownerAgentId = option(options, "owner");
    return {
      value: await withClient(context, location.remote, location.project, async (client) =>
        client.listTasks(
          {
            ...(status === undefined ? {} : {status}),
            ...(ownerAgentId === undefined ? {} : {ownerAgentId}),
            limit,
          },
          location.project,
        ),
      ),
      exitCode: 0,
    };
  }

  const showUsage = usage(
    ["remote", "task", "show"],
    "task_id [--remote REMOTE] [--project PROJECT]",
  );
  const taskId = selected.rest[0];
  if (!taskId || taskId.startsWith("--")) {
    throw new CliUsageError("the following arguments are required: task_id", showUsage);
  }
  const options = parseOptions(
    selected.rest.slice(1),
    [{name: "--remote"}, {name: "--project"}],
    showUsage,
  );
  const location = remoteAndProject(options, context);
  return {
    value: await withClient(context, location.remote, location.project, async (client) =>
      client.getTask(taskId, location.project),
    ),
    exitCode: 0,
  };
}
