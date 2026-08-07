import {CommonsError} from "../contracts/index.js";
import {parseTtlSeconds} from "../core/index.js";
import type {EnrolledRuntimeScope} from "./preflight.js";
import type {RuntimeHookEnvelope} from "./protocol.js";
import {
  mapRuntimeToolResources,
  type RuntimeProtectedResource,
  type RuntimeResourceMappingContext,
} from "./resource-mapping.js";
import type {
  RuntimeHookStateStore,
  RuntimeSessionLeaseRecord,
  RuntimeSessionLeaseMode,
  RuntimeSessionReservation,
} from "./state-store.js";

const MAX_GUARDED_RESOURCES = 32;
const POLICY_DENIAL_CODES = new Set([
  "lease_already_held",
  "lease_conflict",
  "policy_denied",
]);

export interface RuntimeLeaseGrant {
  lease_id: string;
  resource_id: string;
  mode: RuntimeSessionLeaseMode;
  holder_agent_id: string | null;
  fencing_epoch: number;
  expires_at: number;
}

export interface RuntimeOwnedLeaseGrant extends RuntimeLeaseGrant {
  holder_agent_id: string;
}

export interface RuntimeLeaseGatewaySession {
  listActive(): Promise<RuntimeLeaseGrant[]>;
  acquire(
    resource: RuntimeProtectedResource,
    holderAgentId: string,
  ): Promise<RuntimeOwnedLeaseGrant>;
  renew(lease: RuntimeOwnedLeaseGrant, ttl: string): Promise<number>;
  release(lease: RuntimeOwnedLeaseGrant): Promise<void>;
  close(): Promise<void>;
}

export interface RuntimeSideEffectGatewayInput {
  scope: EnrolledRuntimeScope;
  reservation: RuntimeSessionReservation;
}

export interface RuntimeSideEffectGateway {
  open(input: RuntimeSideEffectGatewayInput): Promise<RuntimeLeaseGatewaySession>;
}

export interface RuntimeSideEffectGuardInput extends RuntimeSideEffectGatewayInput {
  envelope: RuntimeHookEnvelope;
  keepClaimAlive?: () => void;
}

export type RuntimeSideEffectGuardOutcome =
  | {disposition: "read_only"; leases: []}
  | {disposition: "delegated"; leases: []}
  | {disposition: "guarded"; leases: RuntimeOwnedLeaseGrant[]}
  | {
      disposition: "deny";
      leases: [];
      retryable: boolean;
      reason_code: string;
      reason: string;
      context: string;
      resource?: {resource_id: string; lease_id?: string; fencing_epoch?: number};
    };

export interface RuntimeSideEffectGuard {
  guard(input: RuntimeSideEffectGuardInput): Promise<RuntimeSideEffectGuardOutcome>;
}

export interface CreateRuntimeSideEffectGuardOptions {
  state: RuntimeHookStateStore;
  gateway: RuntimeSideEffectGateway;
  mappingContext(
    input: RuntimeSideEffectGuardInput,
  ): RuntimeResourceMappingContext | Promise<RuntimeResourceMappingContext>;
  nowSeconds?: () => number;
}

function stateKey(reservation: RuntimeSessionReservation) {
  return {
    runtime: reservation.runtime,
    session_id: reservation.session_id,
    workspace: reservation.workspace,
  };
}

function grantFromState(record: RuntimeSessionLeaseRecord): RuntimeOwnedLeaseGrant {
  return {
    lease_id: record.lease_id,
    resource_id: record.resource_id,
    mode: record.mode,
    holder_agent_id: record.holder_agent_id,
    fencing_epoch: record.fencing_epoch,
    expires_at: record.expires_at,
  };
}

function validateGrant(
  grant: RuntimeLeaseGrant,
  resource: RuntimeProtectedResource,
  holderAgentId: string,
  currentSeconds: number,
): RuntimeOwnedLeaseGrant {
  if (
    !grant.lease_id.trim()
    || grant.resource_id !== resource.resource_id
    || grant.mode !== resource.mode
    || grant.holder_agent_id !== holderAgentId
    || !Number.isSafeInteger(grant.fencing_epoch)
    || grant.fencing_epoch < 1
    || !Number.isFinite(grant.expires_at)
    || grant.expires_at <= currentSeconds
  ) {
    throw new CommonsError("runtime lease gateway returned an invalid grant", {
      code: "runtime_lease_invalid_response",
      details: {resource_id: resource.resource_id},
    });
  }
  return grant as RuntimeOwnedLeaseGrant;
}

function exactGrant(
  active: readonly RuntimeLeaseGrant[],
  persisted: RuntimeSessionLeaseRecord,
  resource: RuntimeProtectedResource,
  holderAgentId: string,
  currentSeconds: number,
): RuntimeOwnedLeaseGrant | null {
  const candidate = active.find((lease) => lease.lease_id === persisted.lease_id);
  if (!candidate) return null;
  if (
    candidate.resource_id !== persisted.resource_id
    || candidate.mode !== persisted.mode
    || candidate.holder_agent_id !== persisted.holder_agent_id
    || candidate.fencing_epoch !== persisted.fencing_epoch
    || candidate.resource_id !== resource.resource_id
    || candidate.mode !== resource.mode
    || candidate.holder_agent_id !== holderAgentId
  ) {
    throw new CommonsError("active runtime lease no longer matches persisted ownership", {
      code: "runtime_session_lease_conflict",
      details: {
        resource_id: persisted.resource_id,
        lease_id: persisted.lease_id,
        fencing_epoch: persisted.fencing_epoch,
      },
      remediation:
        "Keep the tool call denied and reconcile the persisted lease before acquiring another mode.",
    });
  }
  return validateGrant(candidate, resource, holderAgentId, currentSeconds);
}

function recoverableGrant(
  active: readonly RuntimeLeaseGrant[],
  resource: RuntimeProtectedResource,
  holderAgentId: string,
  currentSeconds: number,
): RuntimeOwnedLeaseGrant | null {
  const candidate = active.find((lease) =>
    lease.resource_id === resource.resource_id
    && lease.mode === resource.mode
    && lease.holder_agent_id === holderAgentId);
  return candidate ? validateGrant(candidate, resource, holderAgentId, currentSeconds) : null;
}

function currentTime(nowSeconds: () => number): number {
  const seconds = nowSeconds();
  if (!Number.isFinite(seconds)) {
    throw new CommonsError("runtime side-effect clock returned an invalid value", {
      code: "invalid_clock",
    });
  }
  return seconds;
}

function policyDenial(error: unknown): error is CommonsError {
  return error instanceof CommonsError && POLICY_DENIAL_CODES.has(error.code);
}

function claimLost(error: unknown): boolean {
  return error instanceof CommonsError && error.code === "runtime_hook_claim_lost";
}

function keepClaimAlive(input: RuntimeSideEffectGuardInput): void {
  input.keepClaimAlive?.();
}

function safeDetail(error: CommonsError, field: string): string | number | null {
  const value = error.details[field];
  return typeof value === "string" || typeof value === "number" ? value : null;
}

function deniedLease(
  error: CommonsError,
  resource: RuntimeProtectedResource,
): RuntimeSideEffectGuardOutcome {
  const holder = safeDetail(error, "holder_handle")
    ?? safeDetail(error, "holder_agent_id")
    ?? "another Agent";
  const expiresAt = safeDetail(error, "expires_at");
  const expiry = expiresAt === null ? "" : ` The current lease expires at ${String(expiresAt)}.`;
  return {
    disposition: "deny",
    leases: [],
    retryable: true,
    reason_code: error.code,
    reason: `Commons lease denied for ${resource.resource_id}.`,
    context:
      `${String(holder)} currently holds a conflicting lease for ${resource.resource_id}.${expiry} `
      + "Coordinate with the holder or retry after release.",
    resource: {resource_id: resource.resource_id},
  };
}

function saveGrant(
  state: RuntimeHookStateStore,
  reservation: RuntimeSessionReservation,
  grant: RuntimeOwnedLeaseGrant,
): void {
  state.saveSessionLease({...stateKey(reservation), ...grant});
}

function deleteGrant(
  state: RuntimeHookStateStore,
  reservation: RuntimeSessionReservation,
  grant: RuntimeOwnedLeaseGrant,
): void {
  state.deleteSessionLease({
    ...stateKey(reservation),
    resource_id: grant.resource_id,
    lease_id: grant.lease_id,
    fencing_epoch: grant.fencing_epoch,
  });
}

async function rollback(
  state: RuntimeHookStateStore,
  reservation: RuntimeSessionReservation,
  session: RuntimeLeaseGatewaySession,
  grants: readonly RuntimeOwnedLeaseGrant[],
  cause: unknown,
): Promise<void> {
  const failures: Array<{lease_id: string; resource_id: string}> = [];
  for (const grant of [...grants].reverse()) {
    try {
      await session.release(grant);
      deleteGrant(state, reservation, grant);
    } catch {
      failures.push({lease_id: grant.lease_id, resource_id: grant.resource_id});
    }
  }
  if (failures.length > 0) {
    throw new CommonsError("runtime lease rollback failed", {
      code: "runtime_lease_rollback_failed",
      details: {leases: failures},
      remediation:
        "Keep the tool call denied and retry Commons cleanup with the persisted fencing epochs.",
      cause,
    });
  }
}

export function createRuntimeSideEffectGuard(
  options: CreateRuntimeSideEffectGuardOptions,
): RuntimeSideEffectGuard {
  const nowSeconds = options.nowSeconds ?? (() => Date.now() / 1_000);
  return {
    guard: async (input) => {
      const context = await options.mappingContext(input);
      const mapping = mapRuntimeToolResources(input.envelope, context);
      if (mapping.disposition === "read_only" || mapping.disposition === "delegated") {
        return {disposition: mapping.disposition, leases: []};
      }
      if (mapping.disposition === "deny") {
        return {
          disposition: "deny",
          leases: [],
          retryable: false,
          reason_code: mapping.reason_code,
          reason: mapping.reason,
          context: mapping.remediation,
        };
      }
      if (mapping.resources.length > MAX_GUARDED_RESOURCES) {
        return {
          disposition: "deny",
          leases: [],
          retryable: false,
          reason_code: "runtime_resource_limit",
          reason: "The tool call touches too many protected resources for one atomic guard.",
          context: `Split the tool call into batches of at most ${String(MAX_GUARDED_RESOURCES)} resources.`,
        };
      }

      const session = await options.gateway.open(input);
      const newlyAcquired: RuntimeOwnedLeaseGrant[] = [];
      try {
        keepClaimAlive(input);
        let active = await session.listActive();
        keepClaimAlive(input);
        const persisted = new Map(
          options.state
            .listSessionLeases(stateKey(input.reservation))
            .map((lease) => [lease.resource_id, lease]),
        );
        const leases: RuntimeOwnedLeaseGrant[] = [];

        for (const resource of mapping.resources) {
          let grant: RuntimeOwnedLeaseGrant | null = null;
          const saved = persisted.get(resource.resource_id);
          if (saved) {
            grant = exactGrant(
              active,
              saved,
              resource,
              input.reservation.agent_id,
              currentTime(nowSeconds),
            );
            if (!grant) {
              deleteGrant(options.state, input.reservation, grantFromState(saved));
              persisted.delete(resource.resource_id);
            }
          }
          grant ??= recoverableGrant(
            active,
            resource,
            input.reservation.agent_id,
            currentTime(nowSeconds),
          );
          if (grant) saveGrant(options.state, input.reservation, grant);

          if (!grant) {
            try {
              keepClaimAlive(input);
              grant = validateGrant(
                await session.acquire(resource, input.reservation.agent_id),
                resource,
                input.reservation.agent_id,
                currentTime(nowSeconds),
              );
              newlyAcquired.push(grant);
              saveGrant(options.state, input.reservation, grant);
              keepClaimAlive(input);
              active = [...active, grant];
            } catch (error: unknown) {
              if (policyDenial(error)) {
                keepClaimAlive(input);
                active = await session.listActive();
                keepClaimAlive(input);
                const recovered = recoverableGrant(
                  active,
                  resource,
                  input.reservation.agent_id,
                  currentTime(nowSeconds),
                );
                if (recovered) {
                  grant = recovered;
                  saveGrant(options.state, input.reservation, recovered);
                } else {
                  await rollback(
                    options.state,
                    input.reservation,
                    session,
                    newlyAcquired,
                    error,
                  );
                  newlyAcquired.length = 0;
                  return deniedLease(error, resource);
                }
              } else {
                throw error;
              }
            }
          }

          const current = grant;
          if (!current) {
            throw new CommonsError("runtime lease acquisition produced no grant", {
              code: "runtime_lease_invalid_response",
              details: {resource_id: resource.resource_id},
            });
          }
          const renewalWindow = Math.max(60, Math.floor(parseTtlSeconds(resource.ttl) / 2));
          if (current.expires_at - currentTime(nowSeconds) <= renewalWindow) {
            keepClaimAlive(input);
            const renewed = {...current, expires_at: await session.renew(current, resource.ttl)};
            validateGrant(
              renewed,
              resource,
              input.reservation.agent_id,
              currentTime(nowSeconds),
            );
            saveGrant(options.state, input.reservation, renewed);
            keepClaimAlive(input);
            grant = renewed;
          }
          leases.push(grant);
        }
        keepClaimAlive(input);
        return {disposition: "guarded", leases};
      } catch (error: unknown) {
        if (claimLost(error)) throw error;
        if (
          !(
            error instanceof CommonsError
            && error.code === "runtime_lease_rollback_failed"
          )
          && newlyAcquired.length > 0
        ) {
          await rollback(
            options.state,
            input.reservation,
            session,
            newlyAcquired,
            error,
          );
        }
        throw error;
      } finally {
        await session.close();
      }
    },
  };
}
