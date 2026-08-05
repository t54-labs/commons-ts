import {createHash} from "node:crypto";

export type CanonicalJson =
  | boolean
  | null
  | number
  | string
  | CanonicalJson[]
  | {[key: string]: CanonicalJson};

function normalize(value: unknown): CanonicalJson {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (typeof value === "object") {
    const entries = Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => [key, normalize(item)] as const);
    return Object.fromEntries(entries);
  }
  throw new TypeError(`value is not canonical JSON: ${typeof value}`);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export function prettyJson(value: unknown): string {
  return JSON.stringify(normalize(value), null, 2);
}

export function hashAuditEvent(
  previousHash: string,
  eventType: string,
  payload: unknown,
  createdAt: string,
): string {
  return createHash("sha256")
    .update(previousHash, "utf8")
    .update("\0", "utf8")
    .update(eventType, "utf8")
    .update("\0", "utf8")
    .update(createdAt, "utf8")
    .update("\0", "utf8")
    .update(canonicalJson(payload), "utf8")
    .digest("hex");
}
