import {
  RELAY_LEASE_MODES,
  RELAY_TASK_STATUSES,
  RemoteClientError,
} from "../contracts/index.js";
import type {
  RelayLeasePayload,
  RelayLeaseRecord,
  RelayLeaseState,
  RelayTaskRecord,
} from "../contracts/index.js";
import {canonicalResourceId, relayLeaseTtlSeconds} from "../core/index.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function invalidLeaseResponse(message: string): RemoteClientError {
  return new RemoteClientError(message, {
    code: "relay_invalid_response",
    remediation: "Check that the remote runs a compatible Commons Relay.",
  });
}

export function invalidTaskResponse(message: string): RemoteClientError {
  return new RemoteClientError(message, {
    code: "relay_invalid_response",
    remediation: "Check that the remote runs a compatible Commons Relay.",
  });
}

function hasValidTaskIdentity(value: Record<string, unknown>): boolean {
  return (
    typeof value["task_id"] === "string" &&
    typeof value["project_id"] === "string" &&
    typeof value["title"] === "string" &&
    RELAY_TASK_STATUSES.includes(value["status"] as (typeof RELAY_TASK_STATUSES)[number]) &&
    Number.isSafeInteger(value["version"]) &&
    Number(value["version"]) >= 1 &&
    typeof value["created_at"] === "string" &&
    typeof value["updated_at"] === "string"
  );
}

function hasValidTaskDetails(value: Record<string, unknown>): boolean {
  const nullableStrings = [
    "summary",
    "owner_agent_id",
    "current_step",
    "next_step",
    "blocked_reason",
    "completed_at",
  ];
  const progress = value["progress_percent"];
  return (
    nullableStrings.every(
      (field) => value[field] === null || typeof value[field] === "string",
    ) &&
    (progress === null ||
      (Number.isSafeInteger(progress) && Number(progress) >= 0 && Number(progress) <= 100)) &&
    Array.isArray(value["blocked_by"]) &&
    value["blocked_by"].every((item) => typeof item === "string")
  );
}

function hasValidTaskOwner(owner: unknown): boolean {
  if (owner === null) return true;
  return (
    isRecord(owner) &&
    typeof owner["agent_id"] === "string" &&
    (owner["handle"] === null || typeof owner["handle"] === "string") &&
    (owner["contact_code"] === null || typeof owner["contact_code"] === "string") &&
    typeof owner["runtime"] === "string" &&
    typeof owner["status"] === "string" &&
    typeof owner["heartbeat_at"] === "string" &&
    new Set(["idle", "offline", "online"]).has(String(owner["presence"])) &&
    typeof owner["active"] === "boolean" &&
    typeof owner["last_seen_at"] === "string" &&
    Number.isSafeInteger(owner["last_seen_seconds"])
  );
}

export function relayTaskRecord(
  value: unknown,
  context: string,
  expected: {projectId?: string; taskId?: string} = {},
): RelayTaskRecord {
  if (!isRecord(value)) throw invalidTaskResponse(`${context} must be an object`);
  if (!hasValidTaskIdentity(value) || !hasValidTaskDetails(value) || !hasValidTaskOwner(value["owner"])) {
    throw invalidTaskResponse(`${context} has invalid task fields`);
  }
  if (
    (expected.projectId !== undefined && value["project_id"] !== expected.projectId) ||
    (expected.taskId !== undefined && value["task_id"] !== expected.taskId)
  ) {
    throw invalidTaskResponse(`${context} does not match the request context`);
  }
  return value as unknown as RelayTaskRecord;
}

interface ExpectedLeaseContext {
  projectId?: string;
  leaseId?: string;
  holderAgentId?: string;
  resourceId?: string;
  canonicalResourceId?: string;
  mode?: string;
  fencingEpoch?: number;
}

const RELAY_LEASE_STATES = new Set<RelayLeaseState>([
  "active",
  "expired",
  "released",
  "force_released",
]);

function hasValidLeaseFields(value: Record<string, unknown>): boolean {
  return (
    typeof value["lease_id"] === "string" &&
    typeof value["project_id"] === "string" &&
    typeof value["resource_id"] === "string" &&
    typeof value["canonical_resource_id"] === "string" &&
    RELAY_LEASE_MODES.includes(value["mode"] as (typeof RELAY_LEASE_MODES)[number]) &&
    RELAY_LEASE_STATES.has(value["state"] as RelayLeaseState) &&
    (value["holder_agent_id"] === null || typeof value["holder_agent_id"] === "string") &&
    (value["reason"] === null || typeof value["reason"] === "string") &&
    Number.isSafeInteger(value["fencing_epoch"]) &&
    typeof value["acquired_at"] === "string" &&
    typeof value["expires_at"] === "number" &&
    Number.isFinite(value["expires_at"]) &&
    (value["released_at"] === null || typeof value["released_at"] === "string")
  );
}

function matchesExpectedLease(
  value: Record<string, unknown>,
  expected: ExpectedLeaseContext,
): boolean {
  return (
    (expected.projectId === undefined || value["project_id"] === expected.projectId) &&
    (expected.leaseId === undefined || value["lease_id"] === expected.leaseId) &&
    (expected.holderAgentId === undefined ||
      value["holder_agent_id"] === expected.holderAgentId) &&
    (expected.resourceId === undefined || value["resource_id"] === expected.resourceId) &&
    (expected.canonicalResourceId === undefined ||
      value["canonical_resource_id"] === expected.canonicalResourceId) &&
    (expected.mode === undefined || value["mode"] === expected.mode) &&
    (expected.fencingEpoch === undefined ||
      value["fencing_epoch"] === expected.fencingEpoch)
  );
}

export function relayLeaseRecord(
  value: unknown,
  context: string,
  expected: ExpectedLeaseContext = {},
): RelayLeaseRecord {
  if (!isRecord(value)) throw invalidLeaseResponse(`${context} must be an object`);
  if (!hasValidLeaseFields(value)) {
    throw invalidLeaseResponse(`${context} has invalid lease fields`);
  }
  if (!matchesExpectedLease(value, expected)) {
    throw invalidLeaseResponse(`${context} does not match the request context`);
  }
  return value as unknown as RelayLeaseRecord;
}

export function requiredLeaseString(value: unknown, field: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new RemoteClientError(`lease ${field} must be a non-empty string`, {
    code: "relay_payload_invalid",
    details: {field},
  });
}

export function leaseFencingEpoch(value: number): number {
  if (Number.isSafeInteger(value)) return value;
  throw new RemoteClientError("lease fencing_epoch must be a safe integer", {
    code: "relay_payload_invalid",
    details: {field: "fencing_epoch"},
  });
}

export function requestedLeaseMode(value: unknown): string {
  const mode = value === null || value === undefined ? "write" : value;
  if (
    typeof mode === "string" &&
    RELAY_LEASE_MODES.includes(mode as (typeof RELAY_LEASE_MODES)[number])
  ) {
    return mode;
  }
  throw new RemoteClientError("lease mode is invalid", {
    code: "relay_payload_invalid",
    details: {field: "mode"},
  });
}

export function requestedCanonicalResourceId(resourceId: string): string {
  try {
    return canonicalResourceId(resourceId);
  } catch (error: unknown) {
    throw new RemoteClientError("lease resource_id is invalid", {
      code: "relay_payload_invalid",
      details: {field: "resource_id"},
      cause: error,
    });
  }
}

export function renewalTtlArgument(payload: RelayLeasePayload): string {
  if (payload["ttl"] !== null && payload["ttl"] !== undefined && payload["ttl"] !== "") {
    return String(payload["ttl"]);
  }
  if (payload["ttl_seconds"] !== null && payload["ttl_seconds"] !== undefined) {
    return `${relayLeaseTtlSeconds(payload)}s`;
  }
  return "30m";
}
