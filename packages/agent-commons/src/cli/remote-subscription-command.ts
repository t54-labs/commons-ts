import {createEventCursorStore} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {startSubscriptionDaemon, daemonSubscriptions} from "../daemon/index.js";
import {RUNTIME_WAKE_RUNTIMES} from "../runtime-adapters/index.js";
import type {RuntimeWakeRuntime} from "../runtime-adapters/index.js";
import {openRemoteSubscriptionStore, openRuntimeWakeStore} from "../storage/index.js";
import type {RuntimeWakeStore} from "../storage/index.js";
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

function errorCode(error: unknown): string {
  return error instanceof CommonsError ? error.code : "unexpected_error";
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
    const releaseMutation = createEventCursorStore({paths: context.paths})
      .acquireSubscriptionMutation(scope.remote, scope.project, scope.subscriber);
    try {
      const store = openRemoteSubscriptionStore({paths: context.paths});
      let wakes: RuntimeWakeStore;
      try {
        wakes = openRuntimeWakeStore({paths: context.paths});
      } catch (error: unknown) {
        store.close();
        throw error;
      }
      try {
        const subscriptionBinding = store.getAgentBinding(scope);
        const wakeBinding = wakes.getAgentBinding(scope);
        if (
          subscriptionBinding !== null
          && wakeBinding !== null
          && subscriptionBinding !== wakeBinding
        ) {
          throw new CommonsError("subscription and wake target Agent bindings disagree", {
            code: "runtime_wake_subscriber_rebound",
            details: {
              subscriber: scope.subscriber,
              expected_agent_id: subscriptionBinding,
              actual_agent_id: wakeBinding,
            },
            remediation: "Repair the conflicting subscriber state before removing it.",
          });
        }
        const agentId = subscriptionBinding ?? wakeBinding;
        const wakeRemoved = agentId === null
          ? false
          : wakes.removeTarget({...scope, agent_id: agentId});
        const removed = store.removeTarget(scope);
        return {
          value: {ok: true, removed, wake_removed: wakeRemoved, target: scope},
          exitCode: 0,
        };
      } finally {
        try {
          store.close();
        } finally {
          wakes.close();
        }
      }
    } finally {
      releaseMutation();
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
  const agent = agents.find((candidate) => candidate["agent_id"] === agentId);
  if (!agent) {
    throw new CommonsError(`unknown remote Agent: ${agentId}`, {
      code: "unknown_agent",
      details: {...selectedLocation, agent_id: agentId},
      remediation: "Register the Agent before adding its durable subscription.",
    });
  }
  let target;
  let wakeTarget = null;
  const subscriber = remoteOption(options, "subscriber") ?? agentId;
  const releaseMutation = createEventCursorStore({paths: context.paths})
    .acquireSubscriptionMutation(
      selectedLocation.remote,
      selectedLocation.project,
      subscriber,
    );
  try {
    const store = openRemoteSubscriptionStore({paths: context.paths});
    let wakes: RuntimeWakeStore;
    try {
      wakes = openRuntimeWakeStore({paths: context.paths});
    } catch (error: unknown) {
      store.close();
      throw error;
    }
    try {
      const scope = {...selectedLocation, subscriber};
      const previousTarget = store.getTarget(scope);
      const subscriptionBinding = store.getAgentBinding(scope);
      if (subscriptionBinding !== null && subscriptionBinding !== agentId) {
        throw new CommonsError("remote subscription cannot be rebound to another Agent", {
          code: "remote_subscription_subscriber_rebound",
          details: {
            subscriber,
            expected_agent_id: subscriptionBinding,
            actual_agent_id: agentId,
          },
          remediation: "Create a new subscriber id for the new Agent identity.",
        });
      }
      const wakeBinding = wakes.getAgentBinding(scope);
      if (wakeBinding !== null && wakeBinding !== agentId) {
        throw new CommonsError("runtime wake subscriber cannot be rebound to another Agent", {
          code: "runtime_wake_subscriber_rebound",
          details: {
            subscriber,
            expected_agent_id: wakeBinding,
            actual_agent_id: agentId,
          },
          remediation: "Create a new subscriber id for the new Agent identity.",
        });
      }
      const existingWakeTarget = wakes.getTarget(scope);
      wakes.beginActivation({...scope, agent_id: agentId});
      try {
        store.upsertTarget({...scope, agent_id: agentId, enabled: false});
        const runtime = agent["runtime"];
        if (existingWakeTarget !== null) {
          wakes.restoreReconciliation({...scope, agent_id: agentId});
          wakeTarget = existingWakeTarget;
        } else if (
          typeof runtime === "string"
          && (RUNTIME_WAKE_RUNTIMES as readonly string[]).includes(runtime)
        ) {
          wakeTarget = wakes.upsertTarget({
            ...scope,
            agent_id: agentId,
            runtime: runtime as RuntimeWakeRuntime,
            mode: "next_turn",
            workspace: context.cwd,
          });
        } else {
          wakes.restoreReconciliation({...scope, agent_id: agentId});
        }
        target = store.upsertTarget({...scope, agent_id: agentId, enabled: true});
        wakes.completeActivation({...scope, agent_id: agentId});
      } catch (error: unknown) {
        try {
          if (previousTarget === null) {
            store.removeTarget(scope);
          } else {
            store.upsertTarget({
              ...scope,
              agent_id: previousTarget.agent_id,
              enabled: previousTarget.enabled,
            });
          }
        } catch (compensationError: unknown) {
          throw new CommonsError("failed to compensate a rejected subscription activation", {
            code: "remote_subscription_compensation_failed",
            details: {
              subscriber,
              activation_error_code: errorCode(error),
              compensation_error_code: errorCode(compensationError),
            },
            remediation: "Run remote subscribe list and remove the target before retrying.",
            cause: compensationError,
          });
        }
        throw error;
      }
    } finally {
      try {
        store.close();
      } finally {
        wakes.close();
      }
    }
  } finally {
    releaseMutation();
  }
  const supervision = await startSubscriptionDaemon({
    paths: context.paths,
    environment: context.environment,
  });
  return {
    value: {...supervision, target, wake_target: wakeTarget},
    exitCode: supervision["ok"] === true ? 0 : 2,
  };
}
