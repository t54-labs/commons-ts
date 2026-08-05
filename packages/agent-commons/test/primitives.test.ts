import {describe, expect, it} from "vitest";
import {
  canonicalJson,
  hashAuditEvent,
  makeCommonsId,
  parseTtlSeconds,
  utcTimestamp,
} from "../src/core/index.js";

describe("Commons runtime primitives", () => {
  it("derives the Python-compatible identifier from a UUID", () => {
    expect(
      makeCommonsId("agent", () => "12345678-1234-4abc-9def-0123456789ab"),
    ).toBe("agent_1234567812344abc");
  });

  it("formats UTC timestamps at whole-second precision", () => {
    expect(utcTimestamp(() => new Date("2026-08-05T20:01:02.987Z"))).toBe(
      "2026-08-05T20:01:02Z",
    );
  });

  it.each([
    [undefined, 1_800],
    ["", 1_800],
    ["90", 90],
    ["45s", 45],
    ["30m", 1_800],
    ["2h", 7_200],
    ["3d", 259_200],
    [" 2H ", 7_200],
  ])("parses Python-compatible TTL %j", (value, expected) => {
    expect(parseTtlSeconds(value)).toBe(expected);
  });

  it.each(["soon", "1.5h", "-2m", "7w", "999999999999999999999"])(
    "rejects invalid TTL %s",
    (value) => {
      expect(() => parseTtlSeconds(value)).toThrowError(`invalid ttl: ${value}`);
    },
  );
});

describe("audit serialization", () => {
  it("matches the frozen Python compact JSON and SHA-256 vector", () => {
    const payload = {
      workspace: "/tmp/fixtures/工作",
      runtime: "codex",
      agent_id: "agent_1234567812345678",
    };

    expect(canonicalJson(payload)).toBe(
      '{"agent_id":"agent_1234567812345678","runtime":"codex","workspace":"/tmp/fixtures/工作"}',
    );
    expect(
      hashAuditEvent(
        "0".repeat(64),
        "agent.registered",
        payload,
        "2026-08-05T20:00:00Z",
      ),
    ).toBe("c768923228af9ce3d596e1eb9fccf9dfa5bf0b05bf190793deaaff542bf3e171");
  });
});
