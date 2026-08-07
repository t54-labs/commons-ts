import {describe, expect, it} from "vitest";
import {
  RuntimeHookEnvelopeValidator,
  RuntimeHookResultValidator,
  parseRuntimeHookEnvelope,
  parseRuntimeHookResult,
} from "../src/runtime-adapters/index.js";

function sessionStartEnvelope(): Record<string, unknown> {
  return {
    protocol_version: 1,
    runtime: "codex",
    event: "session_start",
    invocation_id: "codex:session_123:startup",
    session_id: "session_123",
    native_event: "SessionStart",
    occurred_at: "2026-08-07T15:40:00.000Z",
    workspace: {
      cwd: "/workspace/example",
      roots: ["/workspace/example"],
    },
    trigger: "startup",
  };
}

describe("canonical runtime-hook protocol", () => {
  it("accepts a privacy-bounded lifecycle event", () => {
    const envelope = sessionStartEnvelope();

    expect(RuntimeHookEnvelopeValidator.Check(envelope)).toBe(true);
    expect(parseRuntimeHookEnvelope(envelope)).toEqual(envelope);
    expect(JSON.stringify(envelope)).not.toContain("prompt");
    expect(JSON.stringify(envelope)).not.toContain("transcript");
  });

  it("accepts a pre-tool event with only the input needed for resource mapping", () => {
    const envelope = {
      protocol_version: 1,
      runtime: "claude-code",
      event: "tool_before",
      invocation_id: "claude:session_123:toolu_456:before",
      session_id: "session_123",
      turn_id: "turn_123",
      native_event: "PreToolUse",
      occurred_at: "2026-08-07T15:40:01Z",
      workspace: {cwd: "/workspace/example", roots: ["/workspace/example"]},
      tool: {
        name: "Bash",
        call_id: "toolu_456",
        input: {command: "git push origin main"},
      },
    };

    expect(parseRuntimeHookEnvelope(envelope)).toEqual(envelope);
  });

  it("rejects unsupported, over-broad, and semantically invalid envelopes", () => {
    expect(() =>
      parseRuntimeHookEnvelope({...sessionStartEnvelope(), runtime: "unknown"}),
    ).toThrowError(/invalid Commons runtime-hook envelope/u);
    expect(() =>
      parseRuntimeHookEnvelope({...sessionStartEnvelope(), prompt: "private request"}),
    ).toThrowError(/invalid Commons runtime-hook envelope/u);
    expect(() =>
      parseRuntimeHookEnvelope({...sessionStartEnvelope(), invocation_id: "contains spaces"}),
    ).toThrowError(/invalid Commons runtime-hook envelope/u);
    expect(() =>
      parseRuntimeHookEnvelope({...sessionStartEnvelope(), event: "tool_before"}),
    ).toThrowError(/tool_before requires tool metadata/u);
    expect(() =>
      parseRuntimeHookEnvelope({
        ...sessionStartEnvelope(),
        tool: {name: "Bash", input: {command: "true"}},
      }),
    ).toThrowError(/session_start must not include tool metadata/u);
    expect(() =>
      parseRuntimeHookEnvelope({
        ...sessionStartEnvelope(),
        event: "tool_before",
        trigger: undefined,
        tool: {name: "Write", input: {content: "x".repeat(32_769)}},
      }),
    ).toThrowError(/tool input exceeds/u);
  });

  it("distinguishes turn completion from task and session cleanup", () => {
    for (const event of ["turn_stop", "task_complete", "task_cancel", "runtime_crash", "session_end"]) {
      const envelope = sessionStartEnvelope();
      envelope["event"] = event;
      expect(Reflect.deleteProperty(envelope, "trigger")).toBe(true);
      expect(parseRuntimeHookEnvelope(envelope).event).toBe(event);
    }
  });

  it("uses a neutral decision instead of bypassing host permissions", () => {
    const neutral = {
      protocol_version: 1,
      invocation_id: "codex:session_123:toolu_456:before",
      status: "applied",
      decision: "neutral",
      retryable: false,
      context: "Commons preflight is current.",
    };
    const denied = {
      protocol_version: 1,
      invocation_id: "codex:session_123:toolu_456:before",
      status: "blocked",
      decision: "deny",
      retryable: false,
      reason_code: "lease_conflict",
      reason: "Another Agent holds the canonical resource lease.",
    };

    expect(RuntimeHookResultValidator.Check(neutral)).toBe(true);
    expect(RuntimeHookResultValidator.Check(denied)).toBe(true);
    expect(
      RuntimeHookResultValidator.Check({
        ...neutral,
        identity: {agent_id: "agent_123", handle: null, contact_code: null},
      }),
    ).toBe(true);
    expect(RuntimeHookResultValidator.Check({...neutral, decision: "allow"})).toBe(false);
    expect(parseRuntimeHookResult(neutral)).toEqual(neutral);
    expect(parseRuntimeHookResult(denied)).toEqual(denied);
    expect(() =>
      parseRuntimeHookResult({...denied, reason_code: undefined, reason: undefined}),
    ).toThrowError(/denied runtime-hook result requires/u);
  });

  it("rejects unbounded model-visible output and arbitrary result fields", () => {
    const base = {
      protocol_version: 1,
      invocation_id: "cline:task_123:1736654400000:before",
      status: "applied",
      decision: "neutral",
      retryable: false,
    };

    expect(RuntimeHookResultValidator.Check({...base, context: "x".repeat(8_193)})).toBe(false);
    expect(RuntimeHookResultValidator.Check({...base, raw_output: "private tool result"})).toBe(false);
  });
});
