import {mkdirSync, mkdtempSync, realpathSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {CommonsError} from "../src/contracts/index.js";
import {
  renderClineHookFailure,
  renderClineHookOutput,
  translateClineHookInput,
} from "../src/runtime-adapters/index.js";

const temporaryDirectories: string[] = [];
const observedAt = "2026-08-08T01:00:00.000Z";

function workspace(): string {
  const path = mkdtempSync(join(tmpdir(), "commons-cline-adapter-"));
  temporaryDirectories.push(path);
  mkdirSync(join(path, "src"), {recursive: true});
  return path;
}

function common(root: string, hookName: string) {
  return {
    clineVersion: "3.0.51",
    hookName,
    timestamp: observedAt,
    taskId: "task_native_123",
    sessionContext: {rootSessionId: "root_native_123", hookLogPath: "/private/log.jsonl"},
    workspaceRoots: [root],
    userId: "private-user@example.com",
    agent_id: "native-main-agent",
    parent_agent_id: null,
    model: "private-model",
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Cline runtime adapter", () => {
  it("maps startup and resume to one derived identity without retaining native Agent metadata", () => {
    const root = workspace();
    const canonicalRoot = realpathSync.native(root);
    const started = translateClineHookInput(common(root, "agent_start"));
    const resumed = translateClineHookInput({
      ...common(root, "agent_resume"),
      timestamp: "2026-08-08T01:05:00.000Z",
      agent_id: "native-main-agent-after-restart",
    });
    expect(started.envelope).toMatchObject({
      runtime: "cline",
      event: "session_start",
      trigger: "startup",
      task_id: "task_native_123",
      workspace: {cwd: canonicalRoot, roots: [canonicalRoot]},
    });
    expect(resumed.envelope).toMatchObject({event: "session_resume", trigger: "resume"});
    expect(started.envelope.session_id).toMatch(/^cline-agent:[a-f0-9]{64}$/u);
    expect(resumed.envelope.session_id).toBe(started.envelope.session_id);
    const serialized = JSON.stringify([started.envelope, resumed.envelope]);
    expect(serialized).not.toContain("native-main-agent");
    expect(serialized).not.toContain("private-user@example.com");
    expect(serialized).not.toContain("private-model");
    expect(serialized).not.toContain("hookLogPath");
  });

  it("isolates parallel native Agents under one root session", () => {
    const root = workspace();
    const first = translateClineHookInput(common(root, "agent_start"));
    const second = translateClineHookInput({
      ...common(root, "agent_start"),
      taskId: "task_native_child",
      sessionContext: {rootSessionId: "root_native_123"},
      agent_id: "native-child-agent",
      parent_agent_id: "native-main-agent",
    });
    expect(second.envelope.session_id).not.toBe(first.envelope.session_id);
    expect(JSON.stringify(second.envelope)).not.toContain("native-child-agent");
    expect(JSON.stringify(second.envelope)).not.toContain("native-main-agent");
  });

  it("retains only resource-bearing tool input and keeps one call idempotent", () => {
    const root = workspace();
    const canonicalRoot = realpathSync.native(root);
    const input = {
      ...common(root, "tool_call"),
      iteration: 3,
      tool_call: {
        id: "call_native_123",
        name: "write_to_file",
        input: {
          path: join(root, "src", "index.ts"),
          content: "SECRET FILE CONTENT",
          token: "SECRET TOKEN",
        },
      },
      preToolUse: {
        toolName: "write_to_file",
        parameters: {content: "SECRET PARAMETER"},
      },
    };
    const first = translateClineHookInput(input);
    const retry = translateClineHookInput({
      ...input,
      timestamp: "2026-08-08T01:00:30.000Z",
    });
    expect(first.envelope).toMatchObject({
      event: "tool_before",
      turn_id: "iteration:3",
      tool: {
        name: "write_to_file",
        call_id: "call_native_123",
        input: {path: join(canonicalRoot, "src", "index.ts")},
      },
    });
    expect(first.envelope.invocation_id).toBe(retry.envelope.invocation_id);
    expect(JSON.stringify(first.envelope)).not.toContain("SECRET");
  });

  it("maps tool outcomes and discards output, errors, and timestamps", () => {
    const root = workspace();
    const translated = translateClineHookInput({
      ...common(root, "tool_result"),
      iteration: 4,
      tool_result: {
        id: "call_native_456",
        name: "execute_command",
        input: {command: "git status", secret: "SECRET INPUT"},
        output: "SECRET OUTPUT",
        error: "SECRET ERROR",
        durationMs: 125,
        startedAt: "SECRET START",
        endedAt: "SECRET END",
      },
      postToolUse: {
        toolName: "execute_command",
        parameters: {},
        result: "SECRET RESULT",
        success: false,
        executionTimeMs: 125,
      },
    });
    expect(translated.envelope).toMatchObject({
      event: "tool_after",
      turn_id: "iteration:4",
      tool: {
        name: "execute_command",
        call_id: "call_native_456",
        input: {command: "git status"},
        outcome: "failed",
        duration_ms: 125,
      },
    });
    expect(JSON.stringify(translated.envelope)).not.toContain("SECRET");
  });

  it("maps Cline task, compaction, prompt, crash, and shutdown boundaries", () => {
    const root = workspace();
    const cases = [
      ["prompt_submit", "prompt_submit", undefined],
      ["agent_end", "turn_stop", undefined],
      ["agent_abort", "turn_stop", undefined],
      ["agent_error", "turn_stop", undefined],
      ["session_shutdown", "session_end", "shutdown"],
    ] as const;
    for (const [native, event, trigger] of cases) {
      const translated = translateClineHookInput({
        ...common(root, native),
        userPromptSubmit: {prompt: "SECRET PROMPT", attachments: ["SECRET ATTACHMENT"]},
        reason: "SECRET REASON",
        error: {name: "Error", message: "SECRET ERROR", stack: "SECRET STACK"},
        turn: {outputText: "SECRET OUTPUT"},
      });
      expect(translated.envelope.event).toBe(event);
      expect(translated.envelope.trigger).toBe(trigger);
      expect(JSON.stringify(translated.envelope)).not.toContain("SECRET");
    }
    expect(translateClineHookInput({
      ...common(root, "pre_compact"),
      preCompact: {
        taskId: "task_native_123",
        ulid: "private-ulid",
        contextSize: 10,
        compactionStrategy: "manual-window",
        contextJsonPath: "/private/context.json",
      },
    }).envelope).toMatchObject({
      event: "context_compact_before",
      trigger: "manual",
    });
  });

  it("renders native cancellation without authorizing Cline", () => {
    const output = renderClineHookOutput("tool_call", {
      protocol_version: 1,
      invocation_id: "cline:abc",
      status: "blocked",
      decision: "deny",
      retryable: true,
      reason_code: "lease_conflict",
      reason: "Another Agent owns the resource.",
      context: "Coordinate with the holder.",
    });
    expect(output).toEqual({
      cancel: true,
      contextModification: "Another Agent owns the resource.\nCoordinate with the holder.",
      errorMessage: "Another Agent owns the resource.\nCoordinate with the holder.",
    });
    expect(JSON.stringify(output)).not.toContain("allow");
  });

  it("fails malformed protected input closed with valid Cline control JSON", () => {
    const error = new CommonsError("invalid fixture", {code: "runtime_hook_invalid"});
    expect(renderClineHookFailure({hookName: "tool_call"}, error)).toEqual({
      cancel: true,
      contextModification:
        "Commons runtime hook failed (runtime_hook_invalid). Retry coordination before this tool call.",
      errorMessage:
        "Commons runtime hook failed (runtime_hook_invalid). Retry coordination before this tool call.",
    });
    const root = workspace();
    expect(() => translateClineHookInput({
      ...common(root, "tool_call"),
      tool_call: {name: "write_to_file", input: {}},
    })).toThrowError(/id is required/u);
  });
});
