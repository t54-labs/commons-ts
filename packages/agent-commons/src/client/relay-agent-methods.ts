import {RemoteClientError} from "../contracts/index.js";
import {normalizeRegisteredRuntime} from "../runtime/index.js";
import type {RelayMethodContext} from "./relay-method-context.js";
import {isRecord} from "./relay-response.js";

export interface RelayAgentMethods {
  registerAgent(
    payload: Record<string, unknown>,
    project?: string,
  ): Promise<Record<string, unknown>>;
  listAgents(project?: string): Promise<Record<string, unknown>[]>;
  heartbeatAgent(
    agentId: string,
    status?: string,
    project?: string,
  ): Promise<Record<string, unknown>>;
}

async function listAgents(
  context: RelayMethodContext,
  project?: string,
): Promise<Record<string, unknown>[]> {
  const response = await context.request({
    method: "GET",
    path: "/v1/agents",
    project: context.resolveProject(project),
  });
  if (!Array.isArray(response) || response.some((item) => !isRecord(item))) {
    throw new RemoteClientError("relay Agent list response must be an array of objects", {
      code: "relay_invalid_response",
    });
  }
  return response as Record<string, unknown>[];
}

async function registerAgent(
  context: RelayMethodContext,
  payload: Record<string, unknown>,
  project?: string,
): Promise<Record<string, unknown>> {
  const response = await context.request({
    method: "POST",
    path: "/v1/agents/register",
    project: context.resolveProject(project),
    payload: {...payload, runtime: normalizeRegisteredRuntime(payload["runtime"])},
    retry: false,
  });
  if (!isRecord(response)) {
    throw new RemoteClientError("relay Agent registration response must be an object", {
      code: "relay_invalid_response",
    });
  }
  return response;
}

async function heartbeatAgent(
  context: RelayMethodContext,
  agentId: string,
  status = "online",
  project?: string,
): Promise<Record<string, unknown>> {
  const response = await context.request({
    method: "POST",
    path: "/v1/agents/heartbeat",
    project: context.resolveProject(project),
    payload: {agent_id: agentId, status},
    retry: true,
  });
  if (!isRecord(response)) {
    throw new RemoteClientError("relay Agent heartbeat response must be an object", {
      code: "relay_invalid_response",
    });
  }
  return response;
}

export function createRelayAgentMethods(context: RelayMethodContext): RelayAgentMethods {
  return {
    registerAgent: (payload, project) => registerAgent(context, payload, project),
    listAgents: (project) => listAgents(context, project),
    heartbeatAgent: (agentId, status, project) =>
      heartbeatAgent(context, agentId, status, project),
  };
}
