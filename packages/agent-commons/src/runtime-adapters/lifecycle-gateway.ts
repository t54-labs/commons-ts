import {createRelayClient} from "../client/index.js";
import type {CommonsEnvironment, RemoteConfigStore} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {canonicalResourceId} from "../core/index.js";
import type {LocalCoordinator} from "../local/index.js";
import type {
  RuntimeLifecycleGateway,
  RuntimeLifecycleGatewayInput,
  RuntimeLifecycleLeaseGrant,
  RuntimeLifecycleLeaseMode,
  RuntimeLifecycleGatewaySession,
  RuntimeLifecycleOwnedLeaseGrant,
} from "./lifecycle.js";

export interface RuntimeLifecycleLocalSession {
  coordinator: LocalCoordinator;
  close(): void;
}

export interface CreateRuntimeLifecycleGatewayOptions {
  environment: CommonsEnvironment;
  remotes: RemoteConfigStore;
  version: string;
  local(): RuntimeLifecycleLocalSession;
}

interface LeaseRecordShape {
  lease_id: string;
  resource_id: string;
  canonical_resource_id: string;
  mode: string;
  holder_agent_id: string | null;
  fencing_epoch: number;
  expires_at: number;
}

function lifecycleMode(value: string): value is RuntimeLifecycleLeaseMode {
  return value === "read"
    || value === "write"
    || value === "exclusive"
    || value === "maintenance";
}

function grant(record: LeaseRecordShape): RuntimeLifecycleLeaseGrant {
  if (
    !record.lease_id.trim()
    || !lifecycleMode(record.mode)
    || !Number.isSafeInteger(record.fencing_epoch)
    || record.fencing_epoch < (record.mode === "read" ? 0 : 1)
    || !Number.isFinite(record.expires_at)
  ) {
    throw new CommonsError("runtime lifecycle gateway returned an invalid active lease", {
      code: "runtime_lifecycle_invalid_response",
      details: {lease_id: record.lease_id || null},
    });
  }
  return {
    lease_id: record.lease_id,
    resource_id: canonicalResourceId(record.canonical_resource_id),
    mode: record.mode,
    holder_agent_id: record.holder_agent_id,
    fencing_epoch: record.fencing_epoch,
    expires_at: record.expires_at,
  };
}

function localGatewaySession(
  local: RuntimeLifecycleLocalSession,
): RuntimeLifecycleGatewaySession {
  return {
    finalInbox: async (agentId) => {
      const inbox = local.coordinator.fetchInbox(agentId, {unreadOnly: true, limit: 200});
      return {
        unread_count: inbox.messages.length,
        inbox_window_complete: inbox.page.window_complete,
      };
    },
    listActive: async () =>
      local.coordinator
        .listLeases(true)
        .map((lease) => grant(lease)),
    release: async (lease) => {
      local.coordinator.releaseLease(lease.lease_id, {
        holderAgentId: lease.holder_agent_id,
        fencingEpoch: lease.fencing_epoch,
      });
    },
    idle: async (agentId) => {
      local.coordinator.heartbeatAgent(agentId, "idle");
    },
    offline: async (agentId) => {
      local.coordinator.unregisterAgent(agentId);
    },
    close: async () => local.close(),
  };
}

async function remoteGatewaySession(
  input: RuntimeLifecycleGatewayInput,
  options: CreateRuntimeLifecycleGatewayOptions,
): Promise<RuntimeLifecycleGatewaySession> {
  const remote = input.scope.remote;
  const project = input.scope.project;
  if (!remote || !project) {
    throw new CommonsError("remote runtime lifecycle has incomplete scope", {
      code: "remote_scope_incomplete",
    });
  }
  const client = createRelayClient({
    config: options.remotes,
    remote,
    project,
    environment: options.environment,
    userAgent: `Commons/${options.version} runtime-lifecycle`,
  });
  return {
    finalInbox: async (agentId) => {
      const inbox = await client.inbox(agentId, {unreadOnly: true, limit: 200}, project);
      return {
        unread_count: inbox.messages.length,
        inbox_window_complete: inbox.page.window_complete,
      };
    },
    listActive: async () =>
      (await client.listLeases(true, project))
        .map((lease) => grant(lease)),
    release: async (lease: RuntimeLifecycleOwnedLeaseGrant) => {
      await client.releaseLease(
        lease.lease_id,
        lease.holder_agent_id,
        lease.fencing_epoch,
        project,
      );
    },
    idle: async (agentId) => {
      await client.heartbeatAgent(agentId, "idle", project);
    },
    offline: async (agentId) => {
      await client.heartbeatAgent(agentId, "offline", project);
    },
    close: async () => client.close(),
  };
}

export function createRuntimeLifecycleGateway(
  options: CreateRuntimeLifecycleGatewayOptions,
): RuntimeLifecycleGateway {
  return {
    open: async (input) =>
      input.scope.mode === "local"
        ? localGatewaySession(options.local())
        : remoteGatewaySession(input, options),
  };
}
