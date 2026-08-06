import {RemoteClientError} from "../contracts/index.js";
import {posixShellJoin} from "../core/index.js";
import {CliUsageError, parseIntegerOption, parseOptions} from "./argv.js";
import {
  remoteCommand,
  remoteOption,
  remoteUsage,
  scopedProject,
  withRemoteClient,
} from "./remote-support.js";
import type {RemoteCommandContext, RemoteCommandResult} from "./remote-support.js";

function positional(
  argv: readonly string[],
  destination: string,
  usage: string,
): {value: string; rest: readonly string[]} {
  const value = argv[0];
  if (!value || value.startsWith("--")) {
    throw new CliUsageError(`the following arguments are required: ${destination}`, usage);
  }
  return {value, rest: argv.slice(1)};
}

function fencingEpochRequired(
  remote: string,
  project: string,
  operation: "renew" | "release",
  leaseId: string,
): RemoteClientError {
  const listAction = posixShellJoin([
    "commons",
    "remote",
    "lease",
    "list",
    "--remote",
    remote,
    "--project",
    project,
    "--active",
    "--json",
  ]);
  return new RemoteClientError(
    `remote lease ${operation} requires --fencing-epoch <epoch> for ${leaseId}`,
    {
      code: "fencing_epoch_required",
      details: {lease_id: leaseId, operation, safe_next_actions: [listAction]},
      remediation:
        `Run \`${listAction}\`, find this lease, and pass its \`fencing_epoch\`. ` +
        "The epoch prevents a stale holder from renewing or releasing a newer lease.",
    },
  );
}

export async function executeRemoteLeaseCommand(
  argv: readonly string[],
  context: RemoteCommandContext,
): Promise<RemoteCommandResult> {
  const commandUsage = remoteUsage(
    ["remote", "lease"],
    "{acquire,list,renew,release} ...",
  );
  const selected = remoteCommand(
    argv,
    ["acquire", "list", "renew", "release"],
    "remote_lease_cmd",
    commandUsage,
  );

  if (selected.command === "acquire") {
    const acquireUsage = remoteUsage(
      ["remote", "lease", "acquire"],
      "resource [--remote REMOTE] [--project PROJECT] [--mode MODE] [--ttl TTL] [--reason REASON] --agent AGENT",
    );
    const resource = positional(selected.rest, "resource", acquireUsage);
    const options = parseOptions(
      resource.rest,
      [
        {name: "--remote"},
        {name: "--project"},
        {name: "--mode"},
        {name: "--ttl"},
        {name: "--reason"},
        {name: "--agent", required: true},
      ],
      acquireUsage,
    );
    const remote = remoteOption(options, "remote") ?? "default";
    const project = remoteOption(options, "project") ?? scopedProject(context, remote);
    return {
      value: await withRemoteClient(context, remote, project, async (client) =>
        client.acquireLease(
          {
            resource_id: resource.value,
            mode: remoteOption(options, "mode") ?? "write",
            ttl: remoteOption(options, "ttl") ?? "30m",
            holder_agent_id: remoteOption(options, "agent") ?? "",
            reason: remoteOption(options, "reason") ?? null,
          },
          project,
        ),
      ),
      exitCode: 0,
    };
  }

  if (selected.command === "list") {
    const listUsage = remoteUsage(
      ["remote", "lease", "list"],
      "[--remote REMOTE] [--project PROJECT] [--active]",
    );
    const options = parseOptions(
      selected.rest,
      [{name: "--remote"}, {name: "--project"}, {name: "--active", flag: true}],
      listUsage,
    );
    const remote = remoteOption(options, "remote") ?? "default";
    const project = remoteOption(options, "project") ?? scopedProject(context, remote);
    return {
      value: await withRemoteClient(context, remote, project, async (client) =>
        client.listLeases(remoteOption(options, "active") === "true", project),
      ),
      exitCode: 0,
    };
  }

  const operation = selected.command as "renew" | "release";
  const operationUsage = remoteUsage(
    ["remote", "lease", operation],
    `lease_id [--remote REMOTE] [--project PROJECT] ${operation === "renew" ? "[--ttl TTL] " : ""}--agent AGENT [--fencing-epoch EPOCH]`,
  );
  const lease = positional(selected.rest, "lease_id", operationUsage);
  const options = parseOptions(
    lease.rest,
    [
      {name: "--remote"},
      {name: "--project"},
      ...(operation === "renew" ? [{name: "--ttl"}] : []),
      {name: "--agent", required: true},
      {name: "--fencing-epoch"},
    ],
    operationUsage,
  );
  const remote = remoteOption(options, "remote") ?? "default";
  const project = remoteOption(options, "project") ?? scopedProject(context, remote);
  const rawEpoch = remoteOption(options, "fencing-epoch");
  const fencingEpoch =
    rawEpoch === undefined
      ? undefined
      : parseIntegerOption(rawEpoch, "--fencing-epoch", operationUsage);
  const holderAgentId = remoteOption(options, "agent") ?? "";
  return {
    value: await withRemoteClient(context, remote, project, async (client) => {
      const resolvedProject = client.resolveProject(project);
      if (fencingEpoch === undefined) {
        throw fencingEpochRequired(remote, resolvedProject, operation, lease.value);
      }
      return operation === "renew"
        ? client.renewLease(
            lease.value,
            holderAgentId,
            fencingEpoch,
            remoteOption(options, "ttl") ?? "30m",
            resolvedProject,
          )
        : client.releaseLease(
            lease.value,
            holderAgentId,
            fencingEpoch,
            resolvedProject,
          );
    }),
    exitCode: 0,
  };
}
