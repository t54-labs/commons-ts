import {randomUUID} from "node:crypto";

export type CommonsIdPrefix =
  | "agent"
  | "artifact"
  | "lease"
  | "msg"
  | "op"
  | "plan"
  | "runtime"
  | "task"
  | "thread";

export type CommonsId<Prefix extends CommonsIdPrefix = CommonsIdPrefix> =
  `${Prefix}_${string}` & {readonly __commonsId: unique symbol};

export type UuidFactory = () => string;
export type DateFactory = () => Date;

export function makeCommonsId<Prefix extends CommonsIdPrefix>(
  prefix: Prefix,
  uuid: UuidFactory = randomUUID,
): CommonsId<Prefix> {
  const hex = uuid().replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error("UUID factory returned an invalid UUID");
  return `${prefix}_${hex.slice(0, 16)}` as CommonsId<Prefix>;
}

export function utcTimestamp(now: DateFactory = () => new Date()): string {
  const value = now();
  if (!Number.isFinite(value.getTime())) throw new Error("clock returned an invalid date");
  return value.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function unixTimestampSeconds(nowMilliseconds: () => number = Date.now): number {
  return nowMilliseconds() / 1_000;
}

export function parseTtlSeconds(ttl?: string, defaultSeconds = 1_800): number {
  if (!ttl) return defaultSeconds;
  const raw = ttl.trim().toLowerCase();
  if (/^[0-9]+$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isSafeInteger(seconds)) return seconds;
    throw new Error(`invalid ttl: ${ttl}`);
  }
  const match = /^([0-9]+)([smhd])$/.exec(raw);
  if (!match) throw new Error(`invalid ttl: ${ttl}`);
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3_600 : 86_400;
  const seconds = amount * multiplier;
  if (!Number.isSafeInteger(seconds)) throw new Error(`invalid ttl: ${ttl}`);
  return seconds;
}
