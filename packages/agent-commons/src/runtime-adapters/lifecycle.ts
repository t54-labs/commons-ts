import {CommonsError} from "../contracts/index.js";
import type {EnrolledRuntimeScope} from "./preflight.js";
import type {RuntimeHookEnvelope, RuntimeHookEventName} from "./protocol.js";
import type {
  RuntimeHookStateStore,
  RuntimeSessionLeaseRecord,
  RuntimeSessionReservation,
} from "./state-store.js";

type RuntimeCleanupEvent = "task_complete" | "task_cancel" | "runtime_crash" | "session_end";

const cleanupEvents = new Set<RuntimeCleanupEvent>([
  "task_complete",
  "task_cancel",
  "runtime_crash",
  "session_end",
]);

function isCleanupEvent(event: RuntimeHookEventName): event is RuntimeCleanupEvent {
  return cleanupEvents.has(event as RuntimeCleanupEvent);
}

export interface RuntimeFinalInboxSnapshot {
  unread_count: number;
  inbox_window_complete: boolean;
}

export type RuntimeLifecycleLeaseMode = "read" | "write" | "exclusive" | "maintenance";

export interface RuntimeLifecycleLeaseGrant {
  lease_id: string;
  resource_id: string;
  mode: RuntimeLifecycleLeaseMode;
  holder_agent_id: string | null;
  fencing_epoch: number;
  expires_at: number;
}

export interface RuntimeLifecycleOwnedLeaseGrant extends RuntimeLifecycleLeaseGrant {
  holder_agent_id: string;
}

export interface RuntimeLifecycleGatewaySession {
  finalInbox(agentId: string): Promise<RuntimeFinalInboxSnapshot>;
  listActive(): Promise<RuntimeLifecycleLeaseGrant[]>;
  release(lease: RuntimeLifecycleOwnedLeaseGrant): Promise<void>;
  idle(agentId: string): Promise<void>;
  offline(agentId: string): Promise<void>;
  close(): Promise<void>;
}

export interface RuntimeLifecycleGatewayInput {
  scope: EnrolledRuntimeScope;
  reservation: RuntimeSessionReservation;
}

export interface RuntimeLifecycleGateway {
  open(input: RuntimeLifecycleGatewayInput): Promise<RuntimeLifecycleGatewaySession>;
}

export interface RuntimeLifecycleInput extends RuntimeLifecycleGatewayInput {
  envelope: RuntimeHookEnvelope;
  keepClaimAlive?: () => void;
}

export type RuntimeLifecycleOutcome =
  | {disposition: "none"}
  | {disposition: "idle"}
  | {
      disposition: "cleaned";
      event: RuntimeCleanupEvent;
      released_count: number;
      reconciled_count: number;
      unread_count: number;
      inbox_window_complete: boolean;
    };

export interface RuntimeLifecycleService {
  transition(input: RuntimeLifecycleInput): Promise<RuntimeLifecycleOutcome>;
}

export interface CreateRuntimeLifecycleServiceOptions {
  state: RuntimeHookStateStore;
  gateway: RuntimeLifecycleGateway;
}

function stateKey(reservation: RuntimeSessionReservation) {
  return {
    runtime: reservation.runtime,
    session_id: reservation.session_id,
    workspace: reservation.workspace,
  };
}

function exactActiveGrant(
  active: readonly RuntimeLifecycleLeaseGrant[],
  persisted: RuntimeSessionLeaseRecord,
): RuntimeLifecycleOwnedLeaseGrant | null {
  const candidate = active.find((lease) => lease.lease_id === persisted.lease_id);
  if (!candidate) return null;
  if (
    candidate.resource_id !== persisted.resource_id
    || candidate.mode !== persisted.mode
    || candidate.holder_agent_id !== persisted.holder_agent_id
    || candidate.fencing_epoch !== persisted.fencing_epoch
    || !Number.isSafeInteger(candidate.fencing_epoch)
    || candidate.fencing_epoch < 1
  ) {
    throw new CommonsError("active cleanup lease no longer matches persisted ownership", {
      code: "runtime_session_lease_conflict",
      details: {
        resource_id: persisted.resource_id,
        lease_id: persisted.lease_id,
        fencing_epoch: persisted.fencing_epoch,
      },
      remediation:
        "Keep the Agent in cleanup state and reconcile fencing before going offline.",
    });
  }
  return candidate as RuntimeLifecycleOwnedLeaseGrant;
}

function ownedActiveGrants(
  active: readonly RuntimeLifecycleLeaseGrant[],
  agentId: string,
): RuntimeLifecycleOwnedLeaseGrant[] {
  return active
    .filter((lease): lease is RuntimeLifecycleOwnedLeaseGrant =>
      lease.holder_agent_id === agentId)
    .sort((left, right) =>
      left.resource_id.localeCompare(right.resource_id)
      || left.lease_id.localeCompare(right.lease_id));
}

function deletePersisted(
  state: RuntimeHookStateStore,
  reservation: RuntimeSessionReservation,
  lease: RuntimeSessionLeaseRecord | RuntimeLifecycleOwnedLeaseGrant,
): void {
  state.deleteSessionLease({
    ...stateKey(reservation),
    resource_id: lease.resource_id,
    lease_id: lease.lease_id,
    fencing_epoch: lease.fencing_epoch,
  });
}

function keepClaimAlive(input: RuntimeLifecycleInput): void {
  input.keepClaimAlive?.();
}

function errorCode(error: unknown): string {
  return error instanceof CommonsError ? error.code : "runtime_cleanup_failed";
}

export function createRuntimeLifecycleService(
  options: CreateRuntimeLifecycleServiceOptions,
): RuntimeLifecycleService {
  return {
    transition: async (input) => {
      const event = input.envelope.event;
      if (event !== "turn_stop" && !isCleanupEvent(event)) {
        return {disposition: "none"};
      }
      if (event === "turn_stop") {
        options.state.assertSessionActive(stateKey(input.reservation));
        const session = await options.gateway.open(input);
        try {
          keepClaimAlive(input);
          await session.idle(input.reservation.agent_id);
          keepClaimAlive(input);
          return {disposition: "idle"};
        } finally {
          await session.close();
        }
      }

      keepClaimAlive(input);
      options.state.beginSessionCleanup(stateKey(input.reservation));
      keepClaimAlive(input);
      const session = await options.gateway.open(input);
      try {
        let inbox: RuntimeFinalInboxSnapshot | null = null;
        let inboxError: unknown = null;
        try {
          keepClaimAlive(input);
          inbox = await session.finalInbox(input.reservation.agent_id);
          keepClaimAlive(input);
          if (
            !Number.isSafeInteger(inbox.unread_count)
            || inbox.unread_count < 0
            || typeof inbox.inbox_window_complete !== "boolean"
          ) {
            throw new CommonsError("runtime final inbox returned an invalid snapshot", {
              code: "runtime_lifecycle_invalid_response",
            });
          }
        } catch (error: unknown) {
          if (error instanceof CommonsError && error.code === "runtime_hook_claim_lost") throw error;
          inboxError = error;
        }

        keepClaimAlive(input);
        const active = await session.listActive();
        keepClaimAlive(input);
        const persisted = options.state.listSessionLeases(stateKey(input.reservation));
        const failures: Array<{lease_id: string; resource_id: string; code: string}> = [];
        const attempted = new Set<string>();
        let releasedCount = 0;
        let reconciledCount = 0;

        for (const record of persisted) {
          let lease: RuntimeLifecycleOwnedLeaseGrant | null;
          try {
            lease = exactActiveGrant(active, record);
          } catch (error: unknown) {
            attempted.add(record.lease_id);
            failures.push({
              lease_id: record.lease_id,
              resource_id: record.resource_id,
              code: errorCode(error),
            });
            continue;
          }
          if (!lease) {
            try {
              keepClaimAlive(input);
              deletePersisted(options.state, input.reservation, record);
              reconciledCount += 1;
            } catch (error: unknown) {
              if (error instanceof CommonsError && error.code === "runtime_hook_claim_lost") {
                throw error;
              }
              failures.push({
                lease_id: record.lease_id,
                resource_id: record.resource_id,
                code: errorCode(error),
              });
            }
            continue;
          }
          attempted.add(lease.lease_id);
          try {
            keepClaimAlive(input);
            await session.release(lease);
            keepClaimAlive(input);
            deletePersisted(options.state, input.reservation, lease);
            releasedCount += 1;
          } catch (error: unknown) {
            if (error instanceof CommonsError && error.code === "runtime_hook_claim_lost") throw error;
            failures.push({
              lease_id: record.lease_id,
              resource_id: record.resource_id,
              code: errorCode(error),
            });
          }
        }

        for (const orphan of ownedActiveGrants(active, input.reservation.agent_id)) {
          if (attempted.has(orphan.lease_id)) continue;
          attempted.add(orphan.lease_id);
          try {
            keepClaimAlive(input);
            await session.release(orphan);
            keepClaimAlive(input);
            releasedCount += 1;
          } catch (error: unknown) {
            if (error instanceof CommonsError && error.code === "runtime_hook_claim_lost") {
              throw error;
            }
            failures.push({
              lease_id: orphan.lease_id,
              resource_id: orphan.resource_id,
              code: errorCode(error),
            });
          }
        }

        keepClaimAlive(input);
        const finalActive = await session.listActive();
        keepClaimAlive(input);
        for (const record of options.state.listSessionLeases(stateKey(input.reservation))) {
          if (finalActive.some((lease) => lease.lease_id === record.lease_id)) continue;
          try {
            deletePersisted(options.state, input.reservation, record);
            reconciledCount += 1;
          } catch (error: unknown) {
            failures.push({
              lease_id: record.lease_id,
              resource_id: record.resource_id,
              code: errorCode(error),
            });
          }
        }
        const remainingPersisted = options.state.listSessionLeases(stateKey(input.reservation));
        const remainingOwned = ownedActiveGrants(finalActive, input.reservation.agent_id);
        if (remainingPersisted.length > 0 || remainingOwned.length > 0) {
          const unresolved = new Map<
            string,
            {lease_id: string; resource_id: string; code: string}
          >();
          for (const failure of failures) unresolved.set(failure.lease_id, failure);
          for (const lease of [...remainingPersisted, ...remainingOwned]) {
            unresolved.set(lease.lease_id, {
              lease_id: lease.lease_id,
              resource_id: lease.resource_id,
              code: "runtime_cleanup_unresolved_ownership",
            });
          }
          throw new CommonsError("runtime cleanup left protected resources unresolved", {
            code: "runtime_cleanup_incomplete",
            details: {leases: [...unresolved.values()]},
            remediation:
              "Keep the Agent in cleanup state and retry with the exact fencing epochs.",
          });
        }

        keepClaimAlive(input);
        await session.offline(input.reservation.agent_id);
        keepClaimAlive(input);
        options.state.completeSessionCleanup(stateKey(input.reservation));
        if (inboxError !== null) {
          throw new CommonsError("runtime final inbox reconciliation failed", {
            code: "runtime_final_inbox_failed",
            remediation:
              "Ownership is released and the Agent is offline; retry the final inbox reconciliation.",
            cause: inboxError,
          });
        }
        if (!inbox) {
          throw new CommonsError("runtime final inbox snapshot is missing", {
            code: "runtime_lifecycle_invalid_response",
          });
        }
        return {
          disposition: "cleaned",
          event,
          released_count: releasedCount,
          reconciled_count: reconciledCount,
          unread_count: inbox.unread_count,
          inbox_window_complete: inbox.inbox_window_complete,
        };
      } finally {
        await session.close();
      }
    },
  };
}
