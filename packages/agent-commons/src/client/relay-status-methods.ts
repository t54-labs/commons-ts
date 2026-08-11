import {RemoteClientError} from "../contracts/index.js";
import type {RelayStatus} from "./relay-client-types.js";
import {missingStatusEndpoint} from "./relay-http.js";
import type {RelayMethodContext} from "./relay-method-context.js";
import {isRecord} from "./relay-response.js";

export interface RelayStatusMethods {
  health(): Promise<Record<string, unknown>>;
  status(project?: string): Promise<RelayStatus>;
}

async function health(context: RelayMethodContext): Promise<Record<string, unknown>> {
  const response = await context.request({
    method: "GET",
    path: "/health",
    requireAuth: false,
  });
  if (!isRecord(response)) {
    throw new RemoteClientError("relay health response must be an object", {
      code: "relay_invalid_response",
    });
  }
  return response;
}

async function authenticatedStatus(
  context: RelayMethodContext,
  project: string,
  listAgents: (project?: string) => Promise<Record<string, unknown>[]>,
): Promise<{response: Record<string, unknown>; legacy: boolean}> {
  try {
    const response = await context.request({
      method: "GET",
      path: "/v1/status",
      project,
    });
    if (!isRecord(response)) {
      throw new RemoteClientError("relay status response must be an object");
    }
    return {response, legacy: false};
  } catch (error: unknown) {
    if (!missingStatusEndpoint(error)) throw error;
    await listAgents(project);
    return {
      response: {ok: true, project_id: project, protocol_version: "legacy"},
      legacy: true,
    };
  }
}

async function status(
  context: RelayMethodContext,
  listAgents: (project?: string) => Promise<Record<string, unknown>[]>,
  project?: string,
): Promise<RelayStatus> {
  const remote = context.currentRemote();
  const healthResponse = await health(context);
  const resolvedProject = context.resolveProject(project);
  const authenticated = await authenticatedStatus(context, resolvedProject, listAgents);
  return {
    ok: Boolean(healthResponse["ok"] && authenticated.response["ok"]),
    remote: context.remoteName,
    url: remote.url,
    project: resolvedProject,
    auth_ready: true,
    legacy_protocol: authenticated.legacy,
    health: healthResponse,
    authenticated: authenticated.response,
  };
}

export function createRelayStatusMethods(
  context: RelayMethodContext,
  listAgents: (project?: string) => Promise<Record<string, unknown>[]>,
): RelayStatusMethods {
  return {
    health: () => health(context),
    status: (project) => status(context, listAgents, project),
  };
}
