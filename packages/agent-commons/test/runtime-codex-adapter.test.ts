import {describe, expect, it} from "vitest";
import {CommonsError} from "../src/contracts/index.js";
import {
  renderCodexHookFailure,
  renderCodexHookOutput,
  translateCodexHookInput,
} from "../src/runtime-adapters/index.js";

const observedAt = new Date("2026-08-07T19:00:00Z");

function common(event: string): Record<string, unknown> {
  return {
    session_id: "thr_123",
    transcript_path: "/private/transcript.jsonl",
    cwd: "/workspace/example",
    hook_event_name: event,
    model: "gpt-secret-model",
    permission_mode: "default",
  };
}

describe("Codex runtime hook adapter", () => {
  it("translates startup and resume without retaining transcript or model metadata", () => {
    const startup = translateCodexHookInput({...common("SessionStart"), source: "startup"}, {
      now: () => observedAt,
    });
    expect(startup).toMatchObject({
      native_event: "SessionStart",
      envelope: {
        runtime: "codex",
        event: "session_start",
        session_id: "thr_123",
        trigger: "startup",
        occurred_at: "2026-08-07T19:00:00Z",
        workspace: {cwd: "/workspace/example", roots: ["/workspace/example"]},
      },
    });
    const resume = translateCodexHookInput({...common("SessionStart"), source: "resume"}, {
      now: () => observedAt,
    });
    expect(resume.envelope).toMatchObject({event: "session_resume", trigger: "resume"});
    const serialized = JSON.stringify([startup.envelope, resume.envelope]);
    expect(serialized).not.toContain("transcript");
    expect(serialized).not.toContain("gpt-secret-model");
  });

  it("maps compaction, prompt, stop, and session end to distinct canonical events", () => {
    expect(translateCodexHookInput({
      ...common("PreCompact"),
      turn_id: "turn_1",
      trigger: "auto",
    }, {now: () => observedAt}).envelope).toMatchObject({
      event: "context_compact_before",
      turn_id: "turn_1",
      trigger: "auto",
    });
    expect(translateCodexHookInput({
      ...common("PostCompact"),
      turn_id: "turn_1",
      trigger: "auto",
    }, {now: () => observedAt}).envelope).toMatchObject({
      event: "context_compact_after",
    });
    const prompt = translateCodexHookInput({
      ...common("UserPromptSubmit"),
      turn_id: "turn_2",
      prompt: "SECRET PROMPT",
    }, {now: () => observedAt});
    expect(prompt.envelope).toMatchObject({event: "prompt_submit", turn_id: "turn_2"});
    expect(JSON.stringify(prompt.envelope)).not.toContain("SECRET PROMPT");
    expect(translateCodexHookInput({
      ...common("Stop"),
      turn_id: "turn_2",
      stop_hook_active: false,
      last_assistant_message: "SECRET RESPONSE",
    }, {now: () => observedAt}).envelope).toMatchObject({event: "turn_stop"});
    expect(translateCodexHookInput({
      ...common("SessionEnd"),
      reason: "other",
    }, {now: () => observedAt}).envelope).toMatchObject({event: "session_end"});
  });

  it("reduces pre-tool input to resource fields and creates a stable invocation id", () => {
    const input = {
      ...common("PreToolUse"),
      turn_id: "turn_3",
      tool_name: "Bash",
      tool_use_id: "call_3",
      tool_input: {
        command: "git status",
        description: "contains a secret",
        token: "never persist me",
      },
    };
    const first = translateCodexHookInput(input, {now: () => observedAt});
    const retry = translateCodexHookInput(input, {
      now: () => new Date("2026-08-07T19:01:00Z"),
    });
    expect(first.envelope).toMatchObject({
      event: "tool_before",
      turn_id: "turn_3",
      tool: {name: "Bash", call_id: "call_3", input: {command: "git status"}},
    });
    expect(first.envelope.invocation_id).toBe(retry.envelope.invocation_id);
    expect(JSON.stringify(first.envelope)).not.toContain("never persist me");
    expect(JSON.stringify(first.envelope)).not.toContain("contains a secret");
    const moved = translateCodexHookInput({...input, cwd: "/workspace/other"}, {
      now: () => observedAt,
    });
    expect(moved.envelope.invocation_id).not.toBe(first.envelope.invocation_id);
  });

  it("maps post-tool output without retaining the native tool response", () => {
    const translated = translateCodexHookInput({
      ...common("PostToolUse"),
      turn_id: "turn_4",
      tool_name: "apply_patch",
      tool_use_id: "call_4",
      tool_input: {command: "*** Begin Patch\n*** End Patch"},
      tool_response: {content: "SECRET TOOL RESPONSE"},
    }, {now: () => observedAt});
    expect(translated.envelope).toMatchObject({
      event: "tool_after",
      tool: {name: "apply_patch", call_id: "call_4", outcome: "unknown"},
    });
    expect(JSON.stringify(translated.envelope)).not.toContain("SECRET TOOL RESPONSE");
  });

  it("renders denial without ever granting host permission", () => {
    const output = renderCodexHookOutput("PreToolUse", {
      protocol_version: 1,
      invocation_id: "codex:abc",
      status: "blocked",
      decision: "deny",
      retryable: true,
      reason_code: "lease_conflict",
      reason: "Another Agent owns the resource.",
      context: "Coordinate with the current holder.",
    });
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Another Agent owns the resource.\nCoordinate with the current holder.",
      },
    });
    expect(JSON.stringify(output)).not.toContain("allow");
  });

  it("injects bounded context only on supported useful boundaries", () => {
    const result = {
      protocol_version: 1 as const,
      invocation_id: "codex:def",
      status: "applied" as const,
      decision: "neutral" as const,
      retryable: false,
      context: "Commons identity and inbox are current.",
    };
    expect(renderCodexHookOutput("SessionStart", result)).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: result.context,
      },
    });
    expect(renderCodexHookOutput("UserPromptSubmit", result)).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: result.context,
      },
    });
    expect(renderCodexHookOutput("PreToolUse", result)).toEqual({});
    expect(renderCodexHookOutput("Stop", result)).toEqual({});
    expect(JSON.stringify(renderCodexHookOutput("PreToolUse", result))).not.toContain("allow");
  });

  it("fails malformed pre-tool input closed with a valid Codex denial", () => {
    const error = new CommonsError("invalid fixture", {code: "runtime_hook_invalid"});
    expect(renderCodexHookFailure({hook_event_name: "PreToolUse"}, error)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Commons runtime hook failed (runtime_hook_invalid). Retry coordination before this tool call.",
      },
    });
    expect(() => translateCodexHookInput({
      ...common("PreToolUse"),
      tool_name: "Bash",
    }, {now: () => observedAt})).toThrowError(/turn_id/u);
  });
});
