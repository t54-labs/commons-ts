import {RemoteClientError} from "../contracts/index.js";
import {projectMismatch, missingStatusEndpoint} from "./relay-http.js";
import {isRecord} from "./relay-response.js";

export interface CanonicalProjectBinding {
  requestedProject: string;
  canonicalProjectId: string;
  statusSupported: boolean;
}

export interface RelayProjectBindingService {
  canonicalProject(project?: string): Promise<CanonicalProjectBinding>;
  requireBoundProject(
    observedProjectId: string,
    binding: CanonicalProjectBinding,
    invalidResponse: () => RemoteClientError,
  ): Promise<void>;
  canonicalProjectPayload<T extends Readonly<Record<string, unknown>>>(
    payload: T,
    requestedProject: string,
    canonicalProjectId: string,
  ): Record<string, unknown>;
}

interface CreateProjectBindingServiceOptions {
  resolveProject(project?: string): string;
  loadStatus(project: string): Promise<unknown>;
}

export function createProjectBindingService(
  options: CreateProjectBindingServiceOptions,
): RelayProjectBindingService {
  async function canonicalProject(project?: string): Promise<CanonicalProjectBinding> {
    const requestedProject = options.resolveProject(project);
    // Display names can be unrelated to durable ids. The authenticated status
    // route is therefore the only authoritative binding for modern Relays.
    let response: unknown;
    try {
      response = await options.loadStatus(requestedProject);
    } catch (error: unknown) {
      if (!missingStatusEndpoint(error)) throw error;
      return {
        requestedProject,
        canonicalProjectId: requestedProject,
        statusSupported: false,
      };
    }
    if (
      !isRecord(response) ||
      response["ok"] !== true ||
      typeof response["project_id"] !== "string" ||
      response["project_id"].length === 0
    ) {
      throw new RemoteClientError("Relay status did not bind the requested Project", {
        code: "relay_invalid_response",
        remediation: "Check that the remote runs a compatible Commons Relay.",
      });
    }
    return {
      requestedProject,
      canonicalProjectId: response["project_id"],
      statusSupported: true,
    };
  }

  async function requireBoundProject(
    observedProjectId: string,
    binding: CanonicalProjectBinding,
    invalidResponse: () => RemoteClientError,
  ): Promise<void> {
    if (observedProjectId === binding.canonicalProjectId) return;

    // A concurrent alias migration can change the canonical id after the
    // mutation. Refresh once before rejecting an otherwise valid response.
    const refreshed = await canonicalProject(binding.requestedProject);
    if (refreshed.statusSupported && observedProjectId === refreshed.canonicalProjectId) return;
    throw invalidResponse();
  }

  function canonicalProjectPayload<T extends Readonly<Record<string, unknown>>>(
    payload: T,
    requestedProject: string,
    canonicalProjectId: string,
  ): Record<string, unknown> {
    const embedded = payload["project_id"];
    if (
      embedded !== undefined &&
      embedded !== null &&
      embedded !== "" &&
      embedded !== requestedProject &&
      embedded !== canonicalProjectId
    ) {
      throw projectMismatch(requestedProject, "payload_project_id", embedded);
    }
    return {...payload, project_id: canonicalProjectId};
  }

  return {canonicalProject, requireBoundProject, canonicalProjectPayload};
}
