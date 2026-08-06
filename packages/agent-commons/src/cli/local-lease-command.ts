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

export function executeLocalLeaseCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(
    ["lease"],
    "{acquire,release,renew,force-release,list,active,conflicts} ...",
  );
  const selected = localCommand(
    argv,
    ["acquire", "release", "renew", "force-release", "list", "active", "conflicts"],
    "lease_cmd",
    commandUsage,
  );

  if (selected.command === "acquire") {
    const acquireUsage = localUsage(
      ["lease", "acquire"],
      "resource [--mode MODE] [--ttl TTL] [--reason REASON] [--agent AGENT]",
    );
    const resource = localPositional(selected.rest, "resource", acquireUsage);
    const options = parseOptions(
      resource.rest,
      [{name: "--mode"}, {name: "--ttl"}, {name: "--reason"}, {name: "--agent"}],
      acquireUsage,
    );
    return {
      value: coordinator.acquireLease({
        resourceId: resource.value,
        mode: option(options, "mode") ?? "write",
        ttl: option(options, "ttl") ?? "30m",
        holderAgentId: option(options, "agent") ?? null,
        reason: option(options, "reason") ?? null,
      }),
      exitCode: 0,
    };
  }

  if (selected.command === "list" || selected.command === "active") {
    const listUsage =
      selected.command === "active"
        ? localUsage(["lease", "active"])
        : localUsage(["lease", "list"], "[--active]");
    const options = parseOptions(
      selected.rest,
      selected.command === "list" ? [{name: "--active", flag: true}] : [],
      listUsage,
    );
    return {
      value: coordinator.listLeases(
        selected.command === "active" || option(options, "active") === "true",
      ),
      exitCode: 0,
    };
  }

  if (selected.command === "conflicts") {
    const conflictsUsage = localUsage(
      ["lease", "conflicts"],
      "resource [--mode MODE]",
    );
    const resource = localPositional(selected.rest, "resource", conflictsUsage);
    const options = parseOptions(resource.rest, [{name: "--mode"}], conflictsUsage);
    return {
      value: coordinator.leaseConflicts(resource.value, option(options, "mode") ?? "write"),
      exitCode: 0,
    };
  }

  const leaseUsage = localUsage(
    ["lease", selected.command],
    `lease_id ${
      selected.command === "renew"
        ? "[--ttl TTL] [--agent AGENT] [--fencing-epoch EPOCH]"
        : selected.command === "release"
          ? "[--agent AGENT] [--fencing-epoch EPOCH]"
          : "--reason REASON [--agent AGENT]"
    }`,
  );
  const lease = localPositional(selected.rest, "lease_id", leaseUsage);
  const options = parseOptions(
    lease.rest,
    selected.command === "renew"
      ? [{name: "--ttl"}, {name: "--agent"}, {name: "--fencing-epoch"}]
      : selected.command === "release"
        ? [{name: "--agent"}, {name: "--fencing-epoch"}]
        : [{name: "--reason", required: true}, {name: "--agent"}],
    leaseUsage,
  );
  if (selected.command === "force-release") {
    return {
      value: coordinator.forceReleaseLease(lease.value, {
        reason: option(options, "reason") ?? "",
        actorAgentId: option(options, "agent") ?? null,
      }),
      exitCode: 0,
    };
  }
  const rawEpoch = option(options, "fencing-epoch");
  const fencingEpoch =
    rawEpoch === undefined
      ? null
      : parseIntegerOption(rawEpoch, "--fencing-epoch", leaseUsage);
  return {
    value:
      selected.command === "renew"
        ? coordinator.renewLease(lease.value, {
            ttl: option(options, "ttl") ?? "30m",
            holderAgentId: option(options, "agent") ?? null,
            fencingEpoch,
          })
        : coordinator.releaseLease(lease.value, {
            holderAgentId: option(options, "agent") ?? null,
            fencingEpoch,
          }),
    exitCode: 0,
  };
}
