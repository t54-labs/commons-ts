import {describe, expect, it} from "vitest";
import {CommonsError} from "../src/contracts/index.js";
import {
  renderClaudeHookFailure,
  renderClaudeHookOutput,
  translateClaudeHookInput,
} from "../src/runtime-adapters/index.js";

const observedAt = new Date("2026-08-07T22:00:00Z");

function common(event: string): Record<string, unknown> {
  return {
    session_id: "claude_session_123",
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: "/workspace/example",
    hook_event_name: event,
    model: "claude-secret-model",
    permission_mode: "default",
  };
}

describe("Claude Code runtime hook adapter", () => {
  it("translates every session-start source without retaining private metadata", () => {
    for (const source of ["startup", "clear", "compact", "fork"] as const) {
      const translated = translateClaudeHookInput({...common("SessionStart"), source}, {
        now: () => observedAt,
      });
      expect(translated).toMatchObject({
        native_event: "SessionStart",
        envelope: {
          runtime: "claude-code",
          event: "session_start",
          session_id: "claude_session_123",
          trigger: source,
          occurred_at: "2026-08-07T22:00:00Z",
          workspace: {cwd: "/workspace/example", roots: ["/workspace/example"]},
        },
      });
      expect(JSON.stringify(translated.envelope)).not.toContain("transcript");
      expect(JSON.stringify(translated.envelope)).not.toContain("claude-secret-model");
    }
    expect(translateClaudeHookInput({
      ...common("SessionStart"),
      source: "resume",
    }, {now: () => observedAt}).envelope).toMatchObject({
      event: "session_resume",
      trigger: "resume",
    });
  });

  it("maps prompt, compaction, stop, stop failure, and advisory session end", () => {
    const prompt = translateClaudeHookInput({
      ...common("UserPromptSubmit"),
      prompt_id: "prompt_1",
      prompt: "SECRET PROMPT",
    }, {now: () => observedAt});
    expect(prompt.envelope).toMatchObject({event: "prompt_submit", turn_id: "prompt_1"});
    expect(JSON.stringify(prompt.envelope)).not.toContain("SECRET PROMPT");

    expect(translateClaudeHookInput({
      ...common("PreCompact"),
      prompt_id: "prompt_1",
      trigger: "auto",
    }, {now: () => observedAt}).envelope).toMatchObject({
      event: "context_compact_before",
      trigger: "auto",
    });
    expect(translateClaudeHookInput({
      ...common("PostCompact"),
      prompt_id: "prompt_1",
      trigger: "manual",
    }, {now: () => observedAt}).envelope).toMatchObject({
      event: "context_compact_after",
      trigger: "manual",
    });
    for (const event of ["Stop", "StopFailure"] as const) {
      const translated = translateClaudeHookInput({
        ...common(event),
        prompt_id: "prompt_1",
        last_assistant_message: "SECRET RESPONSE",
      }, {now: () => observedAt});
      expect(translated.envelope).toMatchObject({event: "turn_stop", turn_id: "prompt_1"});
      expect(JSON.stringify(translated.envelope)).not.toContain("SECRET RESPONSE");
    }
    expect(translateClaudeHookInput({
      ...common("SessionEnd"),
      reason: "prompt_input_exit",
    }, {now: () => observedAt}).envelope).toMatchObject({
      event: "session_end",
      trigger: "other",
    });
  });

  it("accepts lifecycle events before Claude Code assigns a prompt id", () => {
    const compact = translateClaudeHookInput({
      ...common("PreCompact"),
      trigger: "auto",
    }, {now: () => observedAt});
    expect(compact.envelope).toMatchObject({
      event: "context_compact_before",
      trigger: "auto",
    });
    expect(compact.envelope).not.toHaveProperty("turn_id");

    const failure = translateClaudeHookInput({
      ...common("StopFailure"),
      error: "authentication_failed",
      last_assistant_message: "SECRET FAILURE",
    }, {now: () => observedAt});
    expect(failure.envelope).toMatchObject({event: "turn_stop"});
    expect(failure.envelope).not.toHaveProperty("turn_id");
    expect(JSON.stringify(failure.envelope)).not.toContain("SECRET FAILURE");
  });

  it("gives every Claude subagent an isolated stable Commons session identity", () => {
    const toolInput = {
      ...common("PreToolUse"),
      prompt_id: "prompt_subagents",
      agent_type: "Explore",
      tool_name: "Write",
      tool_use_id: "tool_subagents",
      tool_input: {file_path: "/workspace/example/src/shared.ts"},
    };
    const first = translateClaudeHookInput({...toolInput, agent_id: "worker-a"}, {
      now: () => observedAt,
    });
    const retry = translateClaudeHookInput({...toolInput, agent_id: "worker-a"}, {
      now: () => new Date("2026-08-07T22:01:00Z"),
    });
    const second = translateClaudeHookInput({...toolInput, agent_id: "worker-b"}, {
      now: () => observedAt,
    });
    expect(first.envelope.session_id).toMatch(/^claude-subagent:[a-f0-9]{64}$/u);
    expect(first.envelope.session_id).toBe(retry.envelope.session_id);
    expect(first.envelope.invocation_id).toBe(retry.envelope.invocation_id);
    expect(second.envelope.session_id).not.toBe(first.envelope.session_id);
    expect(second.envelope.invocation_id).not.toBe(first.envelope.invocation_id);
    expect(JSON.stringify([first.envelope, second.envelope])).not.toContain("worker-");
  });

  it("maps subagent start and stop without retaining transcripts or final output", () => {
    const started = translateClaudeHookInput({
      ...common("SubagentStart"),
      agent_id: "worker-lifecycle",
      agent_type: "security-reviewer",
    }, {now: () => observedAt});
    const stopped = translateClaudeHookInput({
      ...common("SubagentStop"),
      agent_id: "worker-lifecycle",
      agent_type: "security-reviewer",
      agent_transcript_path: "/private/subagent.jsonl",
      last_assistant_message: "SECRET SUBAGENT RESULT",
      stop_hook_active: false,
    }, {now: () => observedAt});
    expect(started.envelope).toMatchObject({event: "session_start", trigger: "startup"});
    expect(stopped.envelope).toMatchObject({event: "session_end", trigger: "other"});
    expect(stopped.envelope.session_id).toBe(started.envelope.session_id);
    expect(JSON.stringify([started.envelope, stopped.envelope])).not.toContain("SECRET");
    expect(JSON.stringify([started.envelope, stopped.envelope])).not.toContain("transcript");
  });

  it("retains only resource-bearing pre-tool fields and creates stable invocation ids", () => {
    const input = {
      ...common("PreToolUse"),
      prompt_id: "prompt_2",
      tool_name: "Write",
      tool_use_id: "tool_2",
      tool_input: {
        file_path: "/workspace/example/src/index.ts",
        content: "SECRET FILE CONTENT",
        token: "never persist me",
      },
    };
    const first = translateClaudeHookInput(input, {now: () => observedAt});
    const retry = translateClaudeHookInput(input, {
      now: () => new Date("2026-08-07T22:01:00Z"),
    });
    expect(first.envelope).toMatchObject({
      event: "tool_before",
      turn_id: "prompt_2",
      tool: {
        name: "Write",
        call_id: "tool_2",
        input: {file_path: "/workspace/example/src/index.ts"},
      },
    });
    expect(first.envelope.invocation_id).toBe(retry.envelope.invocation_id);
    expect(JSON.stringify(first.envelope)).not.toContain("SECRET FILE CONTENT");
    expect(JSON.stringify(first.envelope)).not.toContain("never persist me");
  });

  it("maps successful and failed post-tool events without retaining results", () => {
    const succeeded = translateClaudeHookInput({
      ...common("PostToolUse"),
      prompt_id: "prompt_3",
      tool_name: "Bash",
      tool_use_id: "tool_3",
      tool_input: {command: "git status", description: "SECRET DESCRIPTION"},
      tool_response: {content: "SECRET TOOL RESPONSE"},
    }, {now: () => observedAt});
    expect(succeeded.envelope).toMatchObject({
      event: "tool_after",
      tool: {name: "Bash", call_id: "tool_3", outcome: "succeeded"},
    });
    const failed = translateClaudeHookInput({
      ...common("PostToolUseFailure"),
      prompt_id: "prompt_3",
      tool_name: "Bash",
      tool_use_id: "tool_3",
      tool_input: {command: "git status"},
      error: "SECRET ERROR",
    }, {now: () => observedAt});
    expect(failed.envelope).toMatchObject({
      event: "tool_after",
      tool: {name: "Bash", call_id: "tool_3", outcome: "failed"},
    });
    expect(JSON.stringify([succeeded.envelope, failed.envelope])).not.toContain("SECRET");
  });

  it("renders native denial without granting Claude Code permission", () => {
    const output = renderClaudeHookOutput("PreToolUse", {
      protocol_version: 1,
      invocation_id: "claude:abc",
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

  it("injects bounded context only at supported boundaries", () => {
    const base = {
      protocol_version: 1 as const,
      invocation_id: "claude:def",
      status: "applied" as const,
      decision: "neutral" as const,
      retryable: false,
      context: "Commons identity and inbox are current.",
    };
    expect(renderClaudeHookOutput("SessionStart", base)).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: base.context,
      },
    });
    expect(renderClaudeHookOutput("UserPromptSubmit", base)).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: base.context,
      },
    });
    expect(renderClaudeHookOutput("PreToolUse", base)).toEqual({});
    expect(renderClaudeHookOutput("PreToolUse", {
      ...base,
      resource: {resource_id: "path:example/src/index.ts", lease_id: "lease_1", fencing_epoch: 1},
    })).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: base.context,
      },
    });
    expect(renderClaudeHookOutput("Stop", base)).toEqual({});
  });

  it("fails malformed pre-tool input closed with valid Claude Code JSON", () => {
    const error = new CommonsError("invalid fixture", {code: "runtime_hook_invalid"});
    expect(renderClaudeHookFailure({hook_event_name: "PreToolUse"}, error)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Commons runtime hook failed (runtime_hook_invalid). Retry coordination before this tool call.",
      },
    });
    expect(() => translateClaudeHookInput({
      ...common("PreToolUse"),
      tool_name: "Bash",
    }, {now: () => observedAt})).toThrowError(/tool_use_id/u);
  });
});
