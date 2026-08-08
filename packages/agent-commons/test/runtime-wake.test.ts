import {describe, expect, it} from "vitest";
import {
  createRuntimeWakeInvocation,
  RUNTIME_WAKE_CAPABILITIES,
  runtimeWakeOutputIsValid,
  type RuntimeWakeRuntime,
} from "../src/runtime-adapters/index.js";

const common = {
  executable: "/opt/Agent Commons/runtime",
  workspace: "/workspace/example",
  remote: "default",
  project: "commons-team",
  agent_id: "agent_123",
  timeout_seconds: 90,
} as const;

describe("runtime wake contract", () => {
  it("publishes separate receipt, next-turn, resume, and new-run capabilities", () => {
    for (const runtime of ["codex", "claude-code", "cline"] as const) {
      expect(RUNTIME_WAKE_CAPABILITIES[runtime]).toMatchObject({
        runtime,
        transport_receipt: true,
        durable_queue: true,
        next_turn_context: true,
        current_session_wake: false,
        new_run: true,
        default_mode: "next_turn",
        automatic_model_run_requires_opt_in: true,
      });
    }
    expect(RUNTIME_WAKE_CAPABILITIES.codex.session_resume).toBe(true);
    expect(RUNTIME_WAKE_CAPABILITIES.codex.session_resume_requires_idle_lock).toBe(true);
    expect(RUNTIME_WAKE_CAPABILITIES["claude-code"].session_resume).toBe(true);
    expect(RUNTIME_WAKE_CAPABILITIES["claude-code"].session_resume_requires_idle_lock).toBe(true);
    expect(RUNTIME_WAKE_CAPABILITIES.cline).toMatchObject({
      session_resume: false,
      session_resume_requires_idle_lock: false,
      resume_surface: null,
      new_run_surface: "cline --json --plan",
    });
  });

  it.each([
    ["codex", ["exec", "resume", "--json", "-c", 'sandbox_mode="read-only"', "session_123", "-"]],
    ["claude-code", ["--print", "--resume=session_123", "--permission-mode", "dontAsk", "--output-format", "json", "--max-turns", "3"]],
  ] as const)("builds a bounded %s session-resume invocation", (runtime, prefix) => {
    const invocation = createRuntimeWakeInvocation({
      ...common,
      runtime,
      mode: "session_resume",
      session_id: "session_123",
    });
    expect(invocation).toMatchObject({
      runtime,
      capability: "session_resume",
      executable: common.executable,
      cwd: common.workspace,
      timeout_ms: 90_000,
      prompt_contains_message_body: false,
      current_session_wake: false,
      automatic_model_run_requires_opt_in: true,
      requires_session_lock: true,
    });
    expect(invocation.argv).toEqual(prefix);
    expect(invocation.stdin).toContain("Commons has durable coordination updates");
    expect(invocation.argv.join(" ")).not.toContain("Commons has durable coordination updates");
    expect(invocation.argv.join(" ")).not.toMatch(/bypass|danger-full-access|permission-mode bypass/u);
  });

  it.each(["codex", "claude-code", "cline"] as RuntimeWakeRuntime[])(
    "builds an explicit %s new run without a session id",
    (runtime) => {
      const invocation = createRuntimeWakeInvocation({...common, runtime, mode: "new_run"});
      expect(invocation.capability).toBe("new_run");
      expect(invocation.requires_session_lock).toBe(false);
      expect(invocation.argv).not.toContain("session_123");
      expect(invocation.argv.join(" ")).not.toMatch(/dangerously|yolo|auto-approve true/u);
    },
  );

  it("uses read-only or plan-oriented defaults for new model runs", () => {
    expect(createRuntimeWakeInvocation({...common, runtime: "codex", mode: "new_run"}).argv)
      .toEqual(expect.arrayContaining(["--sandbox", "read-only", "--cd", common.workspace, "-"]));
    expect(createRuntimeWakeInvocation({...common, runtime: "claude-code", mode: "new_run"}).argv)
      .toEqual(expect.arrayContaining(["--permission-mode", "dontAsk", "--max-turns", "3"]));
    expect(createRuntimeWakeInvocation({...common, runtime: "cline", mode: "new_run"}).argv)
      .toEqual(expect.arrayContaining([
        "--plan",
        "--auto-approve",
        "false",
        "Commons coordination update",
      ]));
  });

  it("validates only the documented structured output shape for each runtime", () => {
    expect(runtimeWakeOutputIsValid("codex", '{"type":"thread.started"}\n{"type":"turn.completed"}\n'))
      .toBe(true);
    expect(runtimeWakeOutputIsValid(
      "cline",
      '{"type":"agent_event","event":{"type":"done","text":"complete"}}\n',
    ))
      .toBe(true);
    expect(runtimeWakeOutputIsValid(
      "claude-code",
      '{"type":"result","subtype":"success","is_error":false}',
    ))
      .toBe(true);
    expect(runtimeWakeOutputIsValid("claude-code", '{"ok":true}\n{"extra":true}'))
      .toBe(false);
    expect(runtimeWakeOutputIsValid(
      "claude-code",
      '{"type":"result","subtype":"error_max_turns","is_error":true}',
    )).toBe(false);
    expect(runtimeWakeOutputIsValid("codex", '{"type":"turn.failed"}\n')).toBe(false);
    expect(runtimeWakeOutputIsValid(
      "cline",
      '{"type":"agent_event","event":{"type":"error"}}\n',
    )).toBe(false);
    expect(runtimeWakeOutputIsValid("codex", "{}\n")).toBe(false);
    expect(runtimeWakeOutputIsValid("codex", "human-readable output")).toBe(false);
    expect(runtimeWakeOutputIsValid("cline", "")).toBe(false);
  });

  it("rejects Cline headless session resume instead of claiming --id is automatable", () => {
    expect(() => createRuntimeWakeInvocation({
      ...common,
      runtime: "cline",
      mode: "session_resume",
      session_id: "session_123",
    })).toThrowError(expect.objectContaining({code: "runtime_wake_mode_unsupported"}));
  });

  it("rejects ambiguous sessions, unsafe identifiers, relative paths, and unbounded timeouts", () => {
    expect(() => createRuntimeWakeInvocation({
      ...common,
      runtime: "codex",
      mode: "session_resume",
    })).toThrowError(expect.objectContaining({code: "runtime_wake_session_required"}));
    expect(() => createRuntimeWakeInvocation({
      ...common,
      runtime: "codex",
      mode: "new_run",
      session_id: "session_123",
    })).toThrowError(expect.objectContaining({code: "runtime_wake_session_forbidden"}));
    expect(() => createRuntimeWakeInvocation({
      ...common,
      runtime: "codex",
      mode: "new_run",
      project: "project with spaces",
    })).toThrowError(expect.objectContaining({code: "invalid_runtime_wake_target"}));
    expect(() => createRuntimeWakeInvocation({
      ...common,
      runtime: "codex",
      mode: "new_run",
      executable: "codex",
    })).toThrowError(expect.objectContaining({code: "invalid_runtime_wake_target"}));
    expect(() => createRuntimeWakeInvocation({
      ...common,
      runtime: "codex",
      mode: "new_run",
      timeout_seconds: 1,
    })).toThrowError(expect.objectContaining({code: "invalid_runtime_wake_target"}));
  });
});
