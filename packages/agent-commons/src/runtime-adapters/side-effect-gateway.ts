import {createRelayClient} from "../client/index.js";
import type {CommonsEnvironment, RemoteConfigStore} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {canonicalResourceId} from "../core/index.js";
import type {LocalCoordinator} from "../local/index.js";
import type {RuntimeProtectedResource} from "./resource-mapping.js";
import type {
  RuntimeLeaseGatewaySession,
  RuntimeLeaseGrant,
  RuntimeOwnedLeaseGrant,
  RuntimeSideEffectGateway,
  RuntimeSideEffectGatewayInput,
} from "./side-effect-guard.js";
import type {RuntimeSessionLeaseMode} from "./state-store.js";

export interface RuntimeSideEffectLocalSession {
  coordinator: LocalCoordinator;
  close(): void;
}

export interface CreateRuntimeSideEffectGatewayOptions {
  environment: CommonsEnvironment;
  remotes: RemoteConfigStore;
  version: string;
  local(): RuntimeSideEffectLocalSession;
}

interface LeaseRecordShape {
  lease_id: string;
  resource_id: string;
  canonical_resource_id?: string;
  mode: string;
  holder_agent_id: string | null;
  fencing_epoch: number;
  expires_at: number;
}

function guardedMode(value: string): value is RuntimeSessionLeaseMode {
  return value === "write" || value === "exclusive" || value === "maintenance";
}

function grant(record: LeaseRecordShape): RuntimeLeaseGrant | null {
  if (!guardedMode(record.mode)) return null;
  return {
    lease_id: record.lease_id,
    resource_id: canonicalResourceId(record.canonical_resource_id ?? record.resource_id),
    mode: record.mode,
    holder_agent_id: record.holder_agent_id,
    fencing_epoch: record.fencing_epoch,
    expires_at: record.expires_at,
  };
}

function ownedGrant(
  record: LeaseRecordShape,
  resource: RuntimeProtectedResource,
  holderAgentId: string,
): RuntimeOwnedLeaseGrant {
  const value = grant(
    record.canonical_resource_id === undefined
      ? {...record, canonical_resource_id: resource.resource_id}
      : record,
  );
  if (
    !value
    || record.resource_id !== resource.resource_id
    || value.resource_id !== resource.resource_id
    || value.mode !== resource.mode
    || value.holder_agent_id !== holderAgentId
  ) {
    throw new CommonsError("runtime lease gateway returned a mismatched grant", {
      code: "runtime_lease_invalid_response",
      details: {resource_id: resource.resource_id},
    });
  }
  return value as RuntimeOwnedLeaseGrant;
}

function localGatewaySession(
  local: RuntimeSideEffectLocalSession,
): RuntimeLeaseGatewaySession {
  return {
    listActive: async () =>
      local.coordinator
        .listLeases(true)
        .map((lease) => grant(lease))
        .filter((lease): lease is RuntimeLeaseGrant => lease !== null),
    acquire: async (resource, holderAgentId) =>
      ownedGrant(
        local.coordinator.acquireLease({
          resourceId: resource.resource_id,
          mode: resource.mode,
          ttl: resource.ttl,
          reason: resource.reason,
          holderAgentId,
        }),
        resource,
        holderAgentId,
      ),
    renew: async (lease, ttl) =>
      local.coordinator.renewLease(lease.lease_id, {
        ttl,
        holderAgentId: lease.holder_agent_id,
        fencingEpoch: lease.fencing_epoch,
      }).expires_at,
    release: async (lease) => {
      local.coordinator.releaseLease(lease.lease_id, {
        holderAgentId: lease.holder_agent_id,
        fencingEpoch: lease.fencing_epoch,
      });
    },
    close: async () => local.close(),
  };
}

async function remoteGatewaySession(
  input: RuntimeSideEffectGatewayInput,
  options: CreateRuntimeSideEffectGatewayOptions,
): Promise<RuntimeLeaseGatewaySession> {
  const remote = input.scope.remote;
  const project = input.scope.project;
  if (!remote || !project) {
    throw new CommonsError("remote runtime guard has incomplete scope", {
      code: "remote_scope_incomplete",
    });
  }
  const client = createRelayClient({
    config: options.remotes,
    remote,
    project,
    environment: options.environment,
    userAgent: `Commons/${options.version} runtime-side-effect-guard`,
  });
  return {
    listActive: async () =>
      (await client.listLeases(true, project))
        .map((lease) => grant(lease))
        .filter((lease): lease is RuntimeLeaseGrant => lease !== null),
    acquire: async (resource, holderAgentId) =>
      ownedGrant(
        await client.acquireLease(
          {
            resource_id: resource.resource_id,
            mode: resource.mode,
            ttl: resource.ttl,
            reason: resource.reason,
            holder_agent_id: holderAgentId,
          },
          project,
        ),
        resource,
        holderAgentId,
      ),
    renew: async (lease, ttl) =>
      (await client.renewLease(
        lease.lease_id,
        lease.holder_agent_id,
        lease.fencing_epoch,
        ttl,
        project,
      )).expires_at,
    release: async (lease) => {
      await client.releaseLease(
        lease.lease_id,
        lease.holder_agent_id,
        lease.fencing_epoch,
        project,
      );
    },
    close: async () => client.close(),
  };
}

export function createRuntimeSideEffectGateway(
  options: CreateRuntimeSideEffectGatewayOptions,
): RuntimeSideEffectGateway {
  return {
    open: async (input) =>
      input.scope.mode === "local"
        ? localGatewaySession(options.local())
        : remoteGatewaySession(input, options),
  };
}
