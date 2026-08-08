import {realpathSync} from "node:fs";
import {resolve} from "node:path";
import type {
  RuntimeWakeClaim,
  RuntimeWakeStore,
  RuntimeWakeTarget,
} from "../storage/index.js";
import type {RuntimeHookEnvelope} from "./protocol.js";
import type {RuntimeSessionReservation} from "./state-store.js";

const NEXT_TURN_CLAIM_TTL_SECONDS = 60;
const NEXT_TURN_MAX_ATTEMPTS = 100;

export interface RuntimeNextTurnScope {
  mode: "local" | "remote";
  workspace: string;
  remote: string | null;
  project: string | null;
}

export interface RuntimeNextTurnInput {
  envelope: RuntimeHookEnvelope;
  scope: RuntimeNextTurnScope;
  reservation: RuntimeSessionReservation;
}

export interface RuntimeNextTurnAttention {
  notification_count: number;
  context: string;
  complete(): void;
  retry(errorCode?: string): void;
}

export interface RuntimeNextTurnService {
  claim(input: RuntimeNextTurnInput): RuntimeNextTurnAttention | null;
}

export interface CreateRuntimeNextTurnServiceOptions {
  openStore(): RuntimeWakeStore;
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function eligibleBoundary(event: RuntimeHookEnvelope["event"]): boolean {
  return event === "session_start"
    || event === "session_resume"
    || event === "prompt_submit";
}

function eligibleTarget(
  target: RuntimeWakeTarget,
  input: RuntimeNextTurnInput,
): boolean {
  return input.scope.mode === "remote"
    && input.scope.remote !== null
    && input.scope.project !== null
    && target.remote === input.scope.remote
    && target.project === input.scope.project
    && target.agent_id === input.reservation.agent_id
    && target.runtime === input.envelope.runtime
    && target.mode === "next_turn"
    && canonicalPath(target.workspace) === canonicalPath(input.scope.workspace);
}

export function runtimeNextTurnContext(count: number): string {
  const noun = count === 1 ? "update is" : "updates are";
  return [
    `Commons attention: ${String(count)} new durable coordination ${noun} waiting in this Agent's inbox.`,
    "Use the installed Commons Skill to inspect and independently verify the updates before shared side effects.",
  ].join(" ");
}

function settleClaims(
  store: RuntimeWakeStore,
  claims: readonly RuntimeWakeClaim[],
  disposition: "complete" | "retry",
  errorCode: string,
): void {
  if (disposition === "complete") {
    store.completeClaims(claims);
  } else {
    store.failClaims(claims.map((claim) => ({
      ...claim,
      claim_id: claim.claim_id,
      target_generation: claim.target_generation,
      error_code: errorCode,
      retry_after_seconds: 0,
      max_attempts: NEXT_TURN_MAX_ATTEMPTS,
    })));
  }
}

export function createRuntimeNextTurnService(
  options: CreateRuntimeNextTurnServiceOptions,
): RuntimeNextTurnService {
  return {
    claim: (input) => {
      if (!eligibleBoundary(input.envelope.event) || input.scope.mode !== "remote") return null;
      const store = options.openStore();
      const claims: RuntimeWakeClaim[] = [];
      try {
        const targets = store.listTargets(true).filter((target) => eligibleTarget(target, input));
        for (const target of targets) {
          const claim = store.claimPending({
            ...target,
            limit: 1_000,
            claim_ttl_seconds: NEXT_TURN_CLAIM_TTL_SECONDS,
            max_attempts: NEXT_TURN_MAX_ATTEMPTS,
          });
          if (claim !== null) claims.push(claim);
        }
        if (claims.length === 0) {
          store.close();
          return null;
        }
      } catch (error: unknown) {
        try {
          settleClaims(store, claims, "retry", "runtime_next_turn_claim_failed");
        } catch {
          // The original claim failure remains the actionable error.
        } finally {
          store.close();
        }
        throw error;
      }

      const notificationCount = new Set(
        claims.flatMap((claim) => claim.notifications.map((notification) => notification.message_id)),
      ).size;
      let settled = false;
      const settle = (disposition: "complete" | "retry", errorCode: string): void => {
        if (settled) return;
        settled = true;
        try {
          settleClaims(store, claims, disposition, errorCode);
        } finally {
          store.close();
        }
      };
      return {
        notification_count: notificationCount,
        context: runtimeNextTurnContext(notificationCount),
        complete: () => settle("complete", "runtime_next_turn_delivered"),
        retry: (errorCode = "runtime_next_turn_abandoned") => settle("retry", errorCode),
      };
    },
  };
}
