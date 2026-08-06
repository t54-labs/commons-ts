export type InboxCursorValue = number | readonly [string, string];

export function encodeInboxCursor(messageSequence: number): string {
  return Buffer.from(JSON.stringify({v: 1, before_sequence: messageSequence}), "utf8").toString(
    "base64url",
  );
}

export function decodeInboxCursor(cursor: string): InboxCursorValue | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as {v?: unknown}).v === 1 &&
    Number.isSafeInteger((value as {before_sequence?: unknown}).before_sequence) &&
    Number((value as {before_sequence: number}).before_sequence) > 0
  ) {
    return Number((value as {before_sequence: number}).before_sequence);
  }
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((item) => typeof item === "string" && item.length > 0)
  ) {
    return [String(value[0]), String(value[1])] as const;
  }
  return null;
}
