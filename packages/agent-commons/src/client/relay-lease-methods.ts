import {RemotePolicyDenied} from "../contracts/index.js";
import type {
  RelayLeasePayload,
  RelayLeaseRecord,
  RelayLeaseRelease,
  RelayLeaseRenewal,
} from "../contracts/index.js";
import {posixShellJoin} from "../core/index.js";
import type {RelayCoordinationContext} from "./relay-method-context.js";
import type {CanonicalProjectBinding} from "./relay-project-binding.js";
import {
  invalidLeaseResponse,
  isRecord,
  leaseFencingEpoch,
  relayLeaseRecord,
  renewalTtlArgument,
  requestedCanonicalResourceId,
  requestedLeaseMode,
  requiredLeaseString,
} from "./relay-response.js";

export interface RelayLeaseMethods {
  acquireLease(payload: RelayLeasePayload, project?: string): Promise<RelayLeaseRecord>;
  listLeases(activeOnly?: boolean, project?: string): Promise<RelayLeaseRecord[]>;
  renewLease(
    leaseId: string,
    holderAgentId: string,
    fencingEpoch: number,
    ttl: string | number,
    project?: string,
  ): Promise<RelayLeaseRenewal>;
  releaseLease(
    leaseId: string,
    holderAgentId: string,
    fencingEpoch: number,
    project?: string,
  ): Promise<RelayLeaseRelease>;
}

function leaseListAction(
  context: RelayCoordinationContext,
  project: string,
): string {
  return posixShellJoin([
    "commons",
    "remote",
    "lease",
    "list",
    "--remote",
    context.remoteName,
    "--project",
    project,
    "--active",
  ]);
}

function conflictNextActions(
  context: RelayCoordinationContext,
  details: Record<string, unknown>,
  payload: RelayLeasePayload,
  project: string,
  requester: string,
  currentHolder: unknown,
): string[] {
  const listAction = leaseListAction(context, project);
  if (String(currentHolder) === requester) {
    const leaseId = String(details["holder_lease_id"] ?? "");
    const fencingEpoch = String(
      details["fencing_epoch"] ?? details["holder_fencing_epoch"] ?? "",
    );
    details["same_holder"] = true;
    return [
      ...(leaseId && fencingEpoch
        ? [
            posixShellJoin([
              "commons",
              "remote",
              "lease",
              "renew",
              leaseId,
              "--remote",
              context.remoteName,
              "--project",
              project,
              "--ttl",
              renewalTtlArgument(payload),
              "--agent",
              requester,
              "--fencing-epoch",
              fencingEpoch,
            ]),
          ]
        : []),
      listAction,
    ];
  }
  const holderHandle = details["holder_handle"];
  const recipient =
    typeof holderHandle === "string" && holderHandle.length > 0
      ? `@${holderHandle}`
      : String(currentHolder);
  const conflictResourceId = String(
    details["resource_id"] ?? payload["resource_id"] ?? "the resource",
  );
  details["coordination_recipient"] = recipient;
  return [
    posixShellJoin([
      "commons",
      "remote",
      "msg",
      "send",
      recipient,
      `Can you release ${conflictResourceId} when done?`,
      "--remote",
      context.remoteName,
      "--project",
      project,
      "--sender",
      requester,
    ]),
    listAction,
  ];
}

async function rethrowLeaseConflict(
  context: RelayCoordinationContext,
  error: RemotePolicyDenied,
  payload: RelayLeasePayload,
  binding: CanonicalProjectBinding,
  defaultProject: string,
  resourceId: string,
  requester: string,
): Promise<never> {
  const currentHolder = error.details["holder_agent_id"];
  if (currentHolder === null || currentHolder === undefined || currentHolder === "") throw error;

  const details = {...error.details};
  let responseProject = defaultProject;
  if (details["project_id"] !== undefined) {
    if (typeof details["project_id"] !== "string") {
      throw invalidLeaseResponse("relay lease denial does not match the request context");
    }
    await context.projectBindings.requireBoundProject(
      details["project_id"],
      binding,
      () => invalidLeaseResponse("relay lease denial does not match the request context"),
    );
    responseProject = details["project_id"];
  }
  if (details["resource_id"] !== undefined && details["resource_id"] !== resourceId) {
    throw invalidLeaseResponse("relay lease denial does not match the request context");
  }
  const holderHandle = details["holder_handle"];
  details["coordination_recipient"] =
    typeof holderHandle === "string" && holderHandle.length > 0
      ? `@${holderHandle}`
      : String(currentHolder);
  details["safe_next_actions"] = conflictNextActions(
    context,
    details,
    payload,
    responseProject,
    requester,
    currentHolder,
  );
  throw new RemotePolicyDenied(error.message, details, error.code, error.remediation);
}

async function acquireLease(
  context: RelayCoordinationContext,
  payload: RelayLeasePayload,
  project?: string,
): Promise<RelayLeaseRecord> {
  const requestedProject = context.resolveProject(project);
  const binding = await context.projectBindings.canonicalProject(requestedProject);
  const resourceId = requiredLeaseString(payload["resource_id"], "resource_id");
  const requester = requiredLeaseString(payload["holder_agent_id"], "holder_agent_id");
  const mode = requestedLeaseMode(payload["mode"]);
  const canonicalResource = requestedCanonicalResourceId(resourceId);
  try {
    const response = await context.request({
      method: "POST",
      path: "/v1/leases/acquire",
      project: binding.canonicalProjectId,
      payload: context.projectBindings.canonicalProjectPayload(
        payload,
        requestedProject,
        binding.canonicalProjectId,
      ),
      retry: false,
    });
    const lease = relayLeaseRecord(response, "relay lease acquisition response", {
      holderAgentId: requester,
      resourceId,
      canonicalResourceId: canonicalResource,
      mode,
    });
    await context.projectBindings.requireBoundProject(
      lease.project_id,
      binding,
      () =>
        invalidLeaseResponse(
          "relay lease acquisition response does not match the request context",
        ),
    );
    return lease;
  } catch (error: unknown) {
    if (!(error instanceof RemotePolicyDenied)) throw error;
    return rethrowLeaseConflict(
      context,
      error,
      payload,
      binding,
      binding.canonicalProjectId,
      resourceId,
      requester,
    );
  }
}

async function listLeases(
  context: RelayCoordinationContext,
  activeOnly = false,
  project?: string,
): Promise<RelayLeaseRecord[]> {
  const binding = await context.projectBindings.canonicalProject(project);
  const response = await context.request({
    method: "GET",
    path: "/v1/leases",
    project: binding.canonicalProjectId,
    query: {active: String(activeOnly)},
  });
  if (!Array.isArray(response)) {
    throw invalidLeaseResponse("relay lease list response must be an array");
  }
  const leases = response.map((item) => relayLeaseRecord(item, "relay lease list item"));
  const responseProjects = new Set(leases.map((lease) => lease.project_id));
  if (responseProjects.size > 1) {
    throw invalidLeaseResponse("relay lease list items do not match one Project");
  }
  const [responseProject] = responseProjects;
  if (responseProject !== undefined) {
    await context.projectBindings.requireBoundProject(
      responseProject,
      binding,
      () => invalidLeaseResponse("relay lease list item does not match the request context"),
    );
  }
  return leases;
}

async function renewLease(
  context: RelayCoordinationContext,
  leaseId: string,
  holderAgentId: string,
  fencingEpoch: number,
  ttl: string | number,
  project?: string,
): Promise<RelayLeaseRenewal> {
  const requestedLeaseId = requiredLeaseString(leaseId, "lease_id");
  const requestedHolder = requiredLeaseString(holderAgentId, "holder_agent_id");
  const requestedEpoch = leaseFencingEpoch(fencingEpoch);
  const binding = await context.projectBindings.canonicalProject(project);
  const response = await context.request({
    method: "POST",
    path: `/v1/leases/${encodeURIComponent(requestedLeaseId)}/renew`,
    project: binding.canonicalProjectId,
    payload: {holder_agent_id: requestedHolder, fencing_epoch: requestedEpoch, ttl},
    retry: false,
  });
  if (!isRecord(response)) {
    throw invalidLeaseResponse("relay lease renewal response must be an object");
  }
  const lease = relayLeaseRecord(response, "relay lease renewal response", {
    leaseId: requestedLeaseId,
    holderAgentId: requestedHolder,
    fencingEpoch: requestedEpoch,
  });
  await context.projectBindings.requireBoundProject(
    lease.project_id,
    binding,
    () => invalidLeaseResponse("relay lease renewal response does not match the request context"),
  );
  if (
    response["ok"] !== true ||
    typeof response["previous_expires_at"] !== "number" ||
    !Number.isFinite(response["previous_expires_at"]) ||
    !Number.isSafeInteger(response["ttl_seconds"]) ||
    Number(response["ttl_seconds"]) <= 0
  ) {
    throw invalidLeaseResponse("relay lease renewal response has invalid renewal fields");
  }
  return lease as RelayLeaseRenewal;
}

async function releaseLease(
  context: RelayCoordinationContext,
  leaseId: string,
  holderAgentId: string,
  fencingEpoch: number,
  project?: string,
): Promise<RelayLeaseRelease> {
  const requestedLeaseId = requiredLeaseString(leaseId, "lease_id");
  const requestedHolder = requiredLeaseString(holderAgentId, "holder_agent_id");
  const requestedEpoch = leaseFencingEpoch(fencingEpoch);
  const projectId = (await context.projectBindings.canonicalProject(project)).canonicalProjectId;
  const response = await context.request({
    method: "POST",
    path: `/v1/leases/${encodeURIComponent(requestedLeaseId)}/release`,
    project: projectId,
    payload: {holder_agent_id: requestedHolder, fencing_epoch: requestedEpoch},
    retry: true,
  });
  if (
    !isRecord(response) ||
    response["ok"] !== true ||
    response["lease_id"] !== requestedLeaseId ||
    response["state"] !== "released" ||
    typeof response["newly_released"] !== "boolean"
  ) {
    throw invalidLeaseResponse("relay lease release response has invalid release fields");
  }
  return response as unknown as RelayLeaseRelease;
}

export function createRelayLeaseMethods(context: RelayCoordinationContext): RelayLeaseMethods {
  return {
    acquireLease: (payload, project) => acquireLease(context, payload, project),
    listLeases: (activeOnly, project) => listLeases(context, activeOnly, project),
    renewLease: (leaseId, holder, epoch, ttl, project) =>
      renewLease(context, leaseId, holder, epoch, ttl, project),
    releaseLease: (leaseId, holder, epoch, project) =>
      releaseLease(context, leaseId, holder, epoch, project),
  };
}
