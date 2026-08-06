import {RelayError} from "../contracts/index.js";
import {RELAY_LEASE_MODES} from "../contracts/index.js";
import type {RelayLeaseMode, RelayLeasePayload} from "../contracts/index.js";
import {parseTtlSeconds} from "./primitives.js";

const LEASE_COMPATIBILITY: Readonly<Record<RelayLeaseMode, ReadonlySet<RelayLeaseMode>>> = {
  observe: new Set(["observe", "read", "write"]),
  read: new Set(["observe", "read"]),
  write: new Set(["observe"]),
  exclusive: new Set(),
  maintenance: new Set(),
};

const FENCED_LEASE_MODES: ReadonlySet<RelayLeaseMode> = new Set([
  "write",
  "exclusive",
  "maintenance",
]);

export function relayLeaseMode(value: unknown): RelayLeaseMode {
  const mode = value ? String(value) : "write";
  if (!(RELAY_LEASE_MODES as readonly string[]).includes(mode)) {
    throw new RelayError(`invalid lease mode: ${mode}`);
  }
  return mode as RelayLeaseMode;
}

export function leaseModesConflict(
  existingMode: RelayLeaseMode,
  requestedMode: RelayLeaseMode,
): boolean {
  return !LEASE_COMPATIBILITY[requestedMode].has(existingMode);
}

export function isFencedLeaseMode(mode: RelayLeaseMode): boolean {
  return FENCED_LEASE_MODES.has(mode);
}

export function relayLeaseTtlSeconds(payload: RelayLeasePayload): number {
  let seconds: number;
  try {
    const suppliedSeconds = payload["ttl_seconds"];
    if (suppliedSeconds !== null && suppliedSeconds !== undefined) {
      const value = typeof suppliedSeconds === "string" ? suppliedSeconds.trim() : suppliedSeconds;
      seconds =
        typeof value === "number"
          ? value
          : typeof value === "string" && /^[+-]?[0-9]+$/.test(value)
            ? Number(value)
            : Number.NaN;
    } else {
      seconds = parseTtlSeconds(payload["ttl"] == null ? undefined : String(payload["ttl"]));
    }
  } catch (error: unknown) {
    throw new RelayError(
      `invalid lease ttl: ${String(payload["ttl"] ?? payload["ttl_seconds"] ?? "")}`,
      {code: "invalid_lease_ttl", cause: error},
    );
  }
  if (!Number.isSafeInteger(seconds)) {
    throw new RelayError(
      `invalid lease ttl: ${String(payload["ttl"] ?? payload["ttl_seconds"] ?? "")}`,
      {code: "invalid_lease_ttl"},
    );
  }
  if (seconds <= 0) {
    throw new RelayError("lease ttl must be greater than zero", {code: "invalid_lease_ttl"});
  }
  return seconds;
}
