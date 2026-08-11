import {isDeepStrictEqual} from "node:util";

export type JsonObject = Record<string, unknown>;

export function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

export function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

export function exactKeys(
  value: JsonObject,
  expected: readonly string[],
  label: string,
): void {
  if (!isDeepStrictEqual(Object.keys(value).sort(), [...expected].sort())) {
    throw new Error(`${label} has unexpected or missing fields`);
  }
}

export function exactStringArray(
  value: unknown,
  expected: readonly string[],
  label: string,
): string[] {
  const values = array(value, label);
  if (
    values.some((entry) => typeof entry !== "string")
    || !isDeepStrictEqual(values, expected)
  ) throw new Error(`${label} is invalid`);
  return [...expected];
}

export function exactInteger<const Expected extends number>(
  value: unknown,
  expected: Expected,
  label: string,
): Expected {
  if (!Number.isSafeInteger(value) || value !== expected) {
    throw new Error(`${label} must equal ${String(expected)}`);
  }
  return expected;
}
