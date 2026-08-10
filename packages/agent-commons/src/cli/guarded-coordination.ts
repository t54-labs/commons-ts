import type {RelayClient} from "../client/index.js";
import {CommonsError} from "../contracts/index.js";
import type {RelayLeaseMode, RelayLeaseState} from "../contracts/index.js";
import {redactSecrets} from "../core/index.js";
import type {LocalCoordinator} from "../local/index.js";

export interface GuardedLeaseGrant {
  lease_id: string;
  project_id?: string;
  resource_id: string;
  mode: RelayLeaseMode;
  holder_agent_id: string | null;
  fencing_epoch: number;
  expires_at: number;
}

export interface GuardedLeaseSnapshot extends GuardedLeaseGrant {
  state: RelayLeaseState;
}

export interface GuardedLeaseAcquireInput {
  resourceId: string;
  mode: string;
  ttl: string;
  reason: string | null;
  holderAgentId: string | null;
}

export interface GuardedOperationStartInput extends GuardedLeaseAcquireInput {
  leaseId: string;
  command: readonly string[];
}

export interface GuardedOperationFinishInput {
  state: "completed" | "failed";
  exitCode: number | null;
  actorAgentId: string | null;
  errorType?: string;
}

export interface GuardedCoordinationSession {
  readonly maxOwnershipCheckIntervalMs: number;
  acquireLease(input: GuardedLeaseAcquireInput): Promise<GuardedLeaseGrant>;
  inspectLease(leaseId: string): Promise<GuardedLeaseSnapshot | undefined>;
  renewLease(lease: GuardedLeaseGrant, ttl: string): Promise<number>;
  releaseLease(lease: GuardedLeaseGrant): Promise<void>;
  startOperation(input: GuardedOperationStartInput): Promise<string | null>;
  finishOperation(
    operationId: string | null,
    input: GuardedOperationFinishInput,
  ): Promise<void>;
  close(): Promise<void>;
}

interface LocalGuardedSession {
  coordinator: LocalCoordinator;
  close(): void;
}

export function createLocalGuardedCoordination(
  local: LocalGuardedSession,
): GuardedCoordinationSession {
  return {
    maxOwnershipCheckIntervalMs: 1_000,
    acquireLease: async (input) =>
      local.coordinator.acquireLease({
        resourceId: input.resourceId,
        mode: input.mode,
        ttl: input.ttl,
        reason: input.reason,
        holderAgentId: input.holderAgentId,
      }),
    inspectLease: async (leaseId) =>
      local.coordinator.listLeases(false).find((lease) => lease.lease_id === leaseId),
    renewLease: async (lease, ttl) =>
      local.coordinator.renewLease(lease.lease_id, {
        ttl,
        holderAgentId: lease.holder_agent_id,
        fencingEpoch: lease.fencing_epoch,
      }).expires_at,
    releaseLease: async (lease) => {
      local.coordinator.releaseLease(lease.lease_id, {
        holderAgentId: lease.holder_agent_id,
        fencingEpoch: lease.fencing_epoch,
      });
    },
    startOperation: async (input) =>
      local.coordinator.startOperation({
        leaseId: input.leaseId,
        resourceId: input.resourceId,
        mode: input.mode,
        command: input.command,
        actorAgentId: input.holderAgentId,
      }).operation_id,
    finishOperation: async (operationId, input) => {
      if (operationId === null) return;
      local.coordinator.finishOperation(operationId, {
        state: input.state,
        exitCode: input.exitCode,
        actorAgentId: input.actorAgentId,
        ...(input.errorType === undefined ? {} : {errorType: input.errorType}),
      });
    },
    close: async () => local.close(),
  };
}

export function createRelayGuardedCoordination(
  client: RelayClient,
  monitorClient: RelayClient,
  project: string,
): GuardedCoordinationSession {
  let activeAgentId: string | null = null;
  let activeLease: GuardedLeaseGrant | undefined;
  let activeReason: string | null = null;
  let busy = false;
  let operationStarted = false;

  async function reportIdle(): Promise<void> {
    if (!busy || !activeAgentId) return;
    await client.heartbeatAgent(activeAgentId, "idle", project);
    busy = false;
  }

  return {
    maxOwnershipCheckIntervalMs: 4_000,
    acquireLease: async (input) => {
      if (!input.holderAgentId) {
        throw new CommonsError("Relay guarded execution requires --agent AGENT", {
          code: "remote_guarded_agent_required",
          details: {project},
          remediation:
            "Register this Agent with the Relay and pass its agent_id through --agent.",
        });
      }
      activeAgentId = input.holderAgentId;
      activeReason = input.reason;
      await client.heartbeatAgent(activeAgentId, "busy", project);
      busy = true;
      try {
        activeLease = await client.acquireLease(
          {
            resource_id: input.resourceId,
            mode: input.mode,
            ttl: input.ttl,
            reason: input.reason,
            holder_agent_id: activeAgentId,
          },
          project,
        );
        return activeLease;
      } catch (error: unknown) {
        try {
          await reportIdle();
        } catch {
          // Preserve the acquisition error; stale busy presence expires automatically.
        }
        throw error;
      }
    },
    inspectLease: async (leaseId) =>
      (await monitorClient.listLeases(true, project)).find((lease) => lease.lease_id === leaseId),
    renewLease: async (lease, ttl) =>
      (await client.renewLease(
        lease.lease_id,
        lease.holder_agent_id ?? "",
        lease.fencing_epoch,
        ttl,
        project,
      )).expires_at,
    releaseLease: async (lease) => {
      await client.releaseLease(
        lease.lease_id,
        lease.holder_agent_id ?? "",
        lease.fencing_epoch,
        project,
      );
    },
    startOperation: async () => {
      operationStarted = true;
      return null;
    },
    finishOperation: async (_operationId, input) => {
      if (!operationStarted || !activeAgentId || !activeLease) return;
      const renderedExitCode = input.exitCode === null ? "unknown" : String(input.exitCode);
      const reason = activeReason ? `; reason=${redactSecrets(activeReason).value}` : "";
      operationStarted = false;
      try {
        await client.sendMessage(
          {
            sender_agent_id: activeAgentId,
            recipient_agent_id: null,
            message_type: "status",
            body:
              `GUARDED ${input.state.toUpperCase()} [${activeLease.lease_id}]: `
              + `${activeLease.resource_id}; mode=${activeLease.mode}; `
              + `fencing_epoch=${String(activeLease.fencing_epoch)}; `
              + `exit_code=${renderedExitCode}${reason}`,
          },
          project,
        );
      } catch {
        // The lease and wrapped command are authoritative; a status broadcast
        // must not replace their result or prevent presence cleanup.
      } finally {
        try {
          await reportIdle();
        } catch {
          // Presence is advisory and close() retries the idle heartbeat.
        }
      }
    },
    close: async () => {
      if (busy) {
        try {
          await reportIdle();
        } catch {
          // Presence is advisory and expires; lease cleanup remains authoritative.
        }
      }
      await Promise.all([client.close(), monitorClient.close()]);
    },
  };
}
