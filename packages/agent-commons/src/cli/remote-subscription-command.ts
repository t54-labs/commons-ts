import {startSubscriptionDaemon, daemonSubscriptions} from "../daemon/index.js";
import {CommonsError} from "../contracts/index.js";
import {openRemoteSubscriptionStore} from "../storage/index.js";
import {CliUsageError, parseOptions} from "./argv.js";
import {
  remoteCommand,
  remoteOption,
  remoteUsage,
  scopedProject,
  withRemoteClient,
  type RemoteCommandContext,
  type RemoteCommandResult,
} from "./remote-support.js";

function location(
  options: Record<string, string | undefined>,
  context: RemoteCommandContext,
): {remote: string; project: string} {
  const remote = remoteOption(options, "remote") ?? "default";
  const definition = context.remotes.get(remote);
  const project =
    remoteOption(options, "project") ?? scopedProject(context, remote) ?? definition.project;
  if (!project) {
    throw new CliUsageError(
      "project is required; pass --project or configure a default project on the remote",
      remoteUsage(["remote", "subscribe"], "{add,list,remove,status} ..."),
    );
  }
  return {remote, project};
}

export async function executeRemoteSubscriptionCommand(
  argv: readonly string[],
  context: RemoteCommandContext,
): Promise<RemoteCommandResult> {
  const commandUsage = remoteUsage(["remote", "subscribe"], "{add,list,remove,status} ...");
  const selected = remoteCommand(
    argv,
    ["add", "list", "remove", "status"],
    "remote_subscribe_cmd",
    commandUsage,
  );
  if (selected.command === "status") {
    parseOptions(selected.rest, [], remoteUsage(["remote", "subscribe", "status"]));
    const value = await daemonSubscriptions({
      paths: context.paths,
      environment: context.environment,
    });
    return {value, exitCode: value["ok"] === true ? 0 : 2};
  }
  if (selected.command === "list") {
    const options = parseOptions(
      selected.rest,
      [
        {name: "--remote"},
        {name: "--project"},
        {name: "--all", flag: true},
      ],
      remoteUsage(
        ["remote", "subscribe", "list"],
        "[--remote REMOTE] [--project PROJECT] [--all]",
      ),
    );
    const remote = remoteOption(options, "remote");
    const project = remoteOption(options, "project");
    const store = openRemoteSubscriptionStore({paths: context.paths});
    try {
      const targets = store
        .listTargets(remoteOption(options, "all") !== "true")
        .filter((target) => (!remote || target.remote === remote) && (!project || target.project === project));
      return {value: {ok: true, count: targets.length, targets}, exitCode: 0};
    } finally {
      store.close();
    }
  }
  if (selected.command === "remove") {
    const options = parseOptions(
      selected.rest,
      [
        {name: "--remote"},
        {name: "--project"},
        {name: "--subscriber", required: true},
      ],
      remoteUsage(
        ["remote", "subscribe", "remove"],
        "[--remote REMOTE] [--project PROJECT] --subscriber SUBSCRIBER",
      ),
    );
    const selectedLocation = location(options, context);
    const scope = {
      ...selectedLocation,
      subscriber: remoteOption(options, "subscriber") ?? "",
    };
    const store = openRemoteSubscriptionStore({paths: context.paths});
    try {
      return {
        value: {ok: true, removed: store.removeTarget(scope), target: scope},
        exitCode: 0,
      };
    } finally {
      store.close();
    }
  }

  const options = parseOptions(
    selected.rest,
    [
      {name: "--remote"},
      {name: "--project"},
      {name: "--agent", required: true},
      {name: "--subscriber"},
    ],
    remoteUsage(
      ["remote", "subscribe", "add"],
      "[--remote REMOTE] [--project PROJECT] --agent AGENT [--subscriber SUBSCRIBER]",
    ),
  );
  const selectedLocation = location(options, context);
  const agentId = remoteOption(options, "agent") ?? "";
  const agents = await withRemoteClient(
    context,
    selectedLocation.remote,
    selectedLocation.project,
    async (client) => client.listAgents(selectedLocation.project),
  );
  if (!agents.some((agent) => agent["agent_id"] === agentId)) {
    throw new CommonsError(`unknown remote Agent: ${agentId}`, {
      code: "unknown_agent",
      details: {...selectedLocation, agent_id: agentId},
      remediation: "Register the Agent before adding its durable subscription.",
    });
  }
  const store = openRemoteSubscriptionStore({paths: context.paths});
  let target;
  try {
    target = store.upsertTarget({
      ...selectedLocation,
      subscriber: remoteOption(options, "subscriber") ?? agentId,
      agent_id: agentId,
    });
  } finally {
    store.close();
  }
  const supervision = await startSubscriptionDaemon({
    paths: context.paths,
    environment: context.environment,
  });
  return {
    value: {...supervision, target},
    exitCode: supervision["ok"] === true ? 0 : 2,
  };
}
