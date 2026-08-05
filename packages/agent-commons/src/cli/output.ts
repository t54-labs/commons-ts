type JsonPrimitive = boolean | null | number | string;
type JsonValue = JsonPrimitive | JsonValue[] | {[key: string]: JsonValue};

function normalizeForJson(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalizeForJson(item));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(([key, item]) => [key, normalizeForJson(item)]),
    );
  }
  return String(value);
}

export function serializeJson(value: unknown): string {
  return `${JSON.stringify(normalizeForJson(value), null, 2)}\n`;
}

export function humanize(value: unknown): string {
  if (typeof value === "string") return `${value}\n`;
  if (value !== null && typeof value === "object" && "ok" in value && value.ok === true) {
    return "ok\n";
  }
  return serializeJson(value);
}
