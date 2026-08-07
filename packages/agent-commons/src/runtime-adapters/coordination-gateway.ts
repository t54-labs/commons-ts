import {hostname as systemHostname} from "node:os";
import {basename} from "node:path";
import {createRelayClient} from "../client/index.js";
import type {
  CommonsEnvironment,
  RemoteConfigStore,
} from "../config/index.js";
import {CommonsError, RemoteClientError, RemotePolicyDenied} from "../contracts/index.js";
import {qualifyName} from "../core/index.js";
import type {LocalCoordinator} from "../local/index.js";
import type {
  RuntimePreflightGateway,
  RuntimePreflightGatewayInput,
  RuntimePreflightSnapshot,
} from "./preflight.js";

export interface RuntimePreflightLocalSession {
  coordinator: LocalCoordinator;
  close(): void;
}

export interface CreateRuntimePreflightGatewayOptions {
  environment: CommonsEnvironment;
  remotes: RemoteConfigStore;
  version: string;
  local(): RuntimePreflightLocalSession;
  hostname?: () => string;
}

function suggestedHandle(error: unknown): string | null {
  if (!(error instanceof RemotePolicyDenied) || error.code !== "agent_handle_conflict") {
    return null;
  }
  const suggestions = error.details["suggested_handles"];
  if (!Array.isArray(suggestions)) return null;
  return suggestions.find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  ) ?? null;
}

function requiredResponseString(
  response: Record<string, unknown>,
  field: string,
): string {
  const value = response[field];
  if (typeof value === "string" && value.trim()) return value;
  throw new CommonsError(`Relay registration returned no ${field}`, {
    code: "runtime_preflight_invalid_response",
    details: {field},
  });
}

function missingRemoteAgent(error: unknown): boolean {
  return error instanceof RemoteClientError
    && (error.code === "agent_not_found" || error.code === "relay_http_404");
}

function localPreflight(
  input: RuntimePreflightGatewayInput,
  options: CreateRuntimePreflightGatewayOptions,
): RuntimePreflightSnapshot {
  const session = options.local();
  try {
    const registration = session.coordinator.registerAgent({
      agentId: input.reservation.agent_id,
      runtime: input.envelope.runtime,
      workspace: input.scope.workspace,
      name: input.reservation.handle,
    });
    session.coordinator.heartbeatAgent(registration.agent_id, "busy");
    const inbox = session.coordinator.fetchInbox(registration.agent_id, {
      unreadOnly: true,
      limit: 200,
    });
    const leases = session.coordinator.listLeases(true);
    return {
      identity: {
        agent_id: registration.agent_id,
        handle: null,
        contact_code: null,
      },
      unread_count: inbox.messages.length,
      inbox_window_complete: inbox.page.window_complete,
      active_lease_count: leases.length,
    };
  } finally {
    session.close();
  }
}

async function remotePreflight(
  input: RuntimePreflightGatewayInput,
  options: CreateRuntimePreflightGatewayOptions,
): Promise<RuntimePreflightSnapshot> {
  const remote = input.scope.remote;
  const project = input.scope.project;
  if (!remote || !project) {
    throw new CommonsError("remote runtime preflight has incomplete scope", {
      code: "remote_scope_incomplete",
    });
  }
  const client = createRelayClient({
    config: options.remotes,
    remote,
    project,
    environment: options.environment,
    userAgent: `Commons/${options.version} runtime-preflight`,
  });
  try {
    const agentId = input.reservation.agent_id;
    let registeredHandle = input.reservation.handle;
    let contactCode = input.reservation.contact_code;
    let heartbeatComplete = false;
    if (contactCode !== null) {
      try {
        await client.heartbeatAgent(agentId, "busy", project);
        heartbeatComplete = true;
      } catch (error: unknown) {
        if (!missingRemoteAgent(error)) throw error;
      }
    }
    if (!heartbeatComplete) {
      let handle = input.reservation.handle;
      let response: Record<string, unknown> | null = null;
      const tried = new Set<string>();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        tried.add(handle);
        try {
          response = await client.registerAgent(
            {
              agent_id: agentId,
              runtime: input.envelope.runtime,
              host: (options.hostname ?? systemHostname)(),
              workspace: basename(input.scope.workspace) || "workspace",
              name: qualifyName(input.profile, handle),
              handle,
              user_name: input.profile.name,
              contact_code: contactCode,
              task_id: null,
            },
            project,
          );
          break;
        } catch (error: unknown) {
          const suggested = suggestedHandle(error);
          if (!suggested || tried.has(suggested)) throw error;
          handle = suggested;
        }
      }
      if (response === null) {
        throw new CommonsError("Relay Agent registration exhausted handle suggestions", {
          code: "agent_handle_conflict",
        });
      }
      const responseAgentId = requiredResponseString(response, "agent_id");
      if (responseAgentId !== agentId) {
        throw new CommonsError("Relay registration returned a different Agent id", {
          code: "runtime_session_identity_conflict",
        });
      }
      registeredHandle = requiredResponseString(response, "handle");
      contactCode = requiredResponseString(response, "contact_code");
      await client.heartbeatAgent(agentId, "busy", project);
    }
    const [inbox, leases] = await Promise.all([
      client.inbox(agentId, {unreadOnly: true, limit: 200}, project),
      client.listLeases(true, project),
    ]);
    return {
      identity: {
        agent_id: agentId,
        handle: registeredHandle,
        contact_code: contactCode,
      },
      unread_count: inbox.messages.length,
      inbox_window_complete: inbox.page.window_complete,
      active_lease_count: leases.length,
    };
  } finally {
    await client.close();
  }
}

export function createRuntimePreflightGateway(
  options: CreateRuntimePreflightGatewayOptions,
): RuntimePreflightGateway {
  return {
    preflight: async (input) =>
      input.scope.mode === "local"
        ? localPreflight(input, options)
        : remotePreflight(input, options),
  };
}
