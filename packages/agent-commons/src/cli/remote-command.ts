import {homedir, hostname} from "node:os";
import {basename, isAbsolute, join} from "node:path";
import {qualifyHandle, qualifyName} from "../core/index.js";
import {resolveRuntimeIdentity} from "../runtime/index.js";
import {CliUsageError, parseOptions} from "./argv.js";
import {executeRemoteInboxAlias, executeRemoteMessageCommand} from "./remote-message-command.js";
import {executeRemoteLeaseCommand} from "./remote-lease-command.js";
import {executeRemoteTaskCommand} from "./remote-task-command.js";
import {executeRemoteSubscriptionCommand} from "./remote-subscription-command.js";
import {
  remoteCommand as command,
  remoteOption as option,
  remoteUsage as usage,
  scopedProject,
  withRemoteClient as withClient,
} from "./remote-support.js";
import type {RemoteCommandContext, RemoteCommandResult} from "./remote-support.js";

function expandUser(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function workspaceValue(
  workspace: string | undefined,
  shareAbsolutePath: boolean,
): {workspace: string | null; redacted: boolean} {
  if (!workspace) return {workspace: null, redacted: false};
  const expanded = expandUser(workspace);
  if (isAbsolute(expanded) && !shareAbsolutePath) {
    return {workspace: basename(expanded) || "workspace", redacted: true};
  }
  return {workspace, redacted: false};
}

async function executeAgent(
  argv: readonly string[],
  context: RemoteCommandContext,
): Promise<RemoteCommandResult> {
  const commandUsage = usage(["remote", "agent"], "{register,list,heartbeat} ...");
  const selected = command(
    argv,
    ["register", "list", "heartbeat"],
    "remote_agent_cmd",
    commandUsage,
  );
  if (selected.command === "register") {
    const options = parseOptions(
      selected.rest,
      [
        {name: "--remote"},
        {name: "--project"},
        {name: "--agent"},
        {name: "--runtime"},
        {name: "--workspace"},
        {name: "--share-workspace-path", flag: true},
        {name: "--device-name"},
        {name: "--name"},
        {name: "--handle"},
        {name: "--contact-code"},
        {name: "--task"},
      ],
      usage(
        ["remote", "agent", "register"],
        "[--remote REMOTE] [--project PROJECT] [--agent AGENT] [--runtime RUNTIME] [--workspace WORKSPACE] [--share-workspace-path] [--device-name DEVICE_NAME] [--name NAME] [--handle HANDLE] [--contact-code CONTACT_CODE] [--task TASK]",
      ),
    );
    const remote = option(options, "remote") ?? "default";
    const project = option(options, "project") ?? scopedProject(context, remote);
    const profile = context.identity.require();
    const agentId = option(options, "agent");
    const runtime = resolveRuntimeIdentity(
      option(options, "runtime"),
      context.environment,
    ).runtime;
    const workspace = workspaceValue(
      option(options, "workspace"),
      option(options, "share-workspace-path") === "true",
    );
    const defaultHandle = [
      runtime,
      workspace.workspace ? basename(workspace.workspace) : undefined,
      agentId ? agentId.slice(-8) : undefined,
    ]
      .filter((value): value is string => Boolean(value))
      .join("-");
    const handle = qualifyHandle(profile, option(options, "handle") ?? defaultHandle);
    const name = qualifyName(profile, option(options, "name") ?? handle);
    const result = await withClient(context, remote, project, async (client) =>
      client.registerAgent(
        {
          agent_id: agentId ?? null,
          runtime,
          host: option(options, "device-name") ?? hostname(),
          workspace: workspace.workspace,
          name,
          handle,
          user_name: profile.name,
          contact_code: option(options, "contact-code") ?? null,
          task_id: option(options, "task") ?? null,
        },
        project,
      ),
    );
    return {
      value: {...result, workspace_path_redacted: workspace.redacted},
      exitCode: 0,
    };
  }

  const options = parseOptions(
    selected.rest,
    [
      {name: "--remote"},
      {name: "--project"},
      ...(selected.command === "heartbeat"
        ? [{name: "--agent", required: true}, {name: "--status"}]
        : []),
    ],
    selected.command === "heartbeat"
      ? usage(
          ["remote", "agent", "heartbeat"],
          "[--remote REMOTE] [--project PROJECT] --agent AGENT [--status STATUS]",
        )
      : usage(["remote", "agent", "list"], "[--remote REMOTE] [--project PROJECT]"),
  );
  const remote = option(options, "remote") ?? "default";
  const project = option(options, "project") ?? scopedProject(context, remote);
  if (selected.command === "list") {
    return {
      value: await withClient(context, remote, project, async (client) =>
        client.listAgents(project),
      ),
      exitCode: 0,
    };
  }
  return {
    value: await withClient(context, remote, project, async (client) =>
      client.heartbeatAgent(
        option(options, "agent") ?? "",
        option(options, "status") ?? "online",
        project,
      ),
    ),
    exitCode: 0,
  };
}

export async function executeRemoteCommand(
  argv: readonly string[],
  context: RemoteCommandContext,
): Promise<RemoteCommandResult> {
  const commandUsage = usage(
    ["remote"],
    "{add,status,agent,msg,inbox,lease,task,subscribe} ...",
  );
  const selected = command(
    argv,
    ["add", "status", "agent", "msg", "inbox", "lease", "task", "subscribe"],
    "remote_cmd",
    commandUsage,
  );
  if (selected.command === "add") {
    const name = selected.rest[0];
    if (!name || name.startsWith("--")) {
      throw new CliUsageError(
        "the following arguments are required: name",
        usage(
          ["remote", "add"],
          "name --url URL [--token-env TOKEN_ENV] [--token-file TOKEN_FILE] [--console-token-env TOKEN_ENV] [--console-token-file TOKEN_FILE] [--project PROJECT]",
        ),
      );
    }
    const options = parseOptions(
      selected.rest.slice(1),
      [
        {name: "--url", required: true},
        {name: "--token-env"},
        {name: "--token-file"},
        {name: "--console-token-env"},
        {name: "--console-token-file"},
        {name: "--project"},
      ],
      usage(
        ["remote", "add"],
        "name --url URL [--token-env TOKEN_ENV] [--token-file TOKEN_FILE] [--console-token-env TOKEN_ENV] [--console-token-file TOKEN_FILE] [--project PROJECT]",
      ),
    );
    const tokenFile = option(options, "token-file");
    const consoleTokenEnv = option(options, "console-token-env");
    const consoleTokenFile = option(options, "console-token-file");
    const project = option(options, "project");
    return {
      value: context.remotes.add({
        name,
        url: option(options, "url") ?? "",
        tokenEnv: option(options, "token-env") ?? "COMMONS_RELAY_TOKEN",
        ...(tokenFile === undefined ? {} : {tokenFile}),
        ...(consoleTokenEnv === undefined ? {} : {consoleTokenEnv}),
        ...(consoleTokenFile === undefined ? {} : {consoleTokenFile}),
        ...(project === undefined ? {} : {project}),
      }),
      exitCode: 0,
    };
  }
  if (selected.command === "status") {
    const options = parseOptions(
      selected.rest,
      [{name: "--remote"}, {name: "--project"}],
      usage(["remote", "status"], "[--remote REMOTE] [--project PROJECT]"),
    );
    const remote = option(options, "remote") ?? "default";
    const project = option(options, "project") ?? scopedProject(context, remote);
    return {
      value: await withClient(context, remote, project, async (client) => client.status(project)),
      exitCode: 0,
    };
  }
  if (selected.command === "msg") return executeRemoteMessageCommand(selected.rest, context);
  if (selected.command === "inbox") return executeRemoteInboxAlias(selected.rest, context);
  if (selected.command === "lease") return executeRemoteLeaseCommand(selected.rest, context);
  if (selected.command === "task") return executeRemoteTaskCommand(selected.rest, context);
  if (selected.command === "subscribe") {
    return executeRemoteSubscriptionCommand(selected.rest, context);
  }
  return executeAgent(selected.rest, context);
}
