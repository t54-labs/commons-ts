import type {DateFactory} from "../core/index.js";

export interface RelayPresenceFields {
  presence: "idle" | "offline" | "online";
  active: boolean;
  last_seen_at: string;
  last_seen_seconds: number;
}

export function relayPresence(
  status: string,
  heartbeatAt: string,
  now: DateFactory,
): RelayPresenceFields {
  const heartbeat = Date.parse(heartbeatAt);
  const ageSeconds = Number.isFinite(heartbeat)
    ? Math.max(0, Math.floor((now().getTime() - heartbeat) / 1_000))
    : 1_000_000_000;
  const presence =
    status === "offline" || ageSeconds > 30 * 60
      ? "offline"
      : status === "idle" || ageSeconds > 2 * 60
        ? "idle"
        : "online";
  return {
    presence,
    active: presence !== "offline",
    last_seen_at: heartbeatAt,
    last_seen_seconds: ageSeconds,
  };
}
