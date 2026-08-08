import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {
  createCommonsPaths,
  createIdentityProfileStore,
  createScopeManager,
} from "../src/config/index.js";
import {createLocalCoordinator} from "../src/local/index.js";
import {
  CLAUDE_RUNTIME_HOOK_EVENTS,
  openRuntimeHookStateStore,
} from "../src/runtime-adapters/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

interface Invocation {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-cli-runtime-claude-"));
  temporaryDirectories.push(root);
  return root;
}

function invocation(environment: Record<string, string>, cwd: string) {
  return async (argv: readonly string[], stdin?: unknown): Promise<Invocation> => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
    };
    const exitCode = await runCli(argv, {
      environment,
      cwd,
      io,
      ...(stdin === undefined
        ? {}
        : {stdin: async () => typeof stdin === "string" ? stdin : JSON.stringify(stdin)}),
    });
    return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
  };
}

function hookArgs(event: string): string[] {
  return [
    "--json",
    "runtime",
    "hook",
    "--target",
    "claude-code",
    "--managed-by",
    "commons-runtime-claude-v1",
    "--expected-event",
    event,
  ];
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Claude Code runtime CLI", () => {
  it("installs through CLAUDE_CONFIG_DIR without replacing unrelated settings", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const config = join(root, "custom-claude-config");
    const workspace = join(root, "workspace");
    mkdirSync(config, {recursive: true});
    mkdirSync(workspace, {recursive: true});
    writeFileSync(join(config, "settings.json"), JSON.stringify({
      disableAllHooks: true,
      hooks: {PreToolUse: [{matcher: "Bash", hooks: [{type: "command", command: "echo keep"}]}]},
    }), "utf8");
    const invoke = invocation({
      HOME: home,
      CLAUDE_CONFIG_DIR: config,
      COMMONS_HOME: join(root, "commons-home"),
      PATH: "",
    }, workspace);

    const installed = await invoke([
      "runtime", "install", "--target", "claude-code", "--scope", "user", "--json",
    ]);
    expect(installed.exitCode, installed.stderr).toBe(0);
    expect(JSON.parse(installed.stdout)).toMatchObject({
      ok: true,
      target: "claude-code",
      scope: "user",
      settings_scope: "user",
      configured: true,
      disabled: true,
      up_to_date: true,
      requires_trust: false,
      owned_handler_count: CLAUDE_RUNTIME_HOOK_EVENTS.length,
    });
    const settings = readFileSync(join(config, "settings.json"), "utf8");
    expect(settings).toContain("echo keep");
    expect(settings).toContain("commons-runtime-claude-v1");
    const parsed = JSON.parse(settings) as {hooks: Record<string, unknown>};
    expect(JSON.stringify(parsed.hooks["SessionEnd"] ?? null))
      .not.toContain("commons-runtime-claude-v1");

    const status = await invoke([
      "runtime", "status", "--target", "claude-code", "--scope", "user", "--json",
    ]);
    expect(JSON.parse(status.stdout)).toMatchObject({
      configured: true,
      disabled: true,
      up_to_date: true,
    });
    const uninstalled = await invoke([
      "runtime", "uninstall", "--target", "claude-code", "--scope", "user", "--json",
    ]);
    expect(uninstalled.exitCode).toBe(0);
    expect(JSON.parse(uninstalled.stdout)).toMatchObject({
      ok: true,
      configured: false,
      removed_handler_count: CLAUDE_RUNTIME_HOOK_EVENTS.length,
    });
    const remaining = readFileSync(join(config, "settings.json"), "utf8");
    expect(remaining).toContain("echo keep");
    expect(remaining).not.toContain("commons-runtime-claude-v1");
  });

  it("keeps one Agent and fenced lease through startup, tool, stop, and resume", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const commonsHome = join(root, "commons-home");
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, "src"), {recursive: true});
    const environment = {
      HOME: home,
      CLAUDE_CONFIG_DIR: join(root, "claude-config"),
      COMMONS_HOME: commonsHome,
      PATH: "",
    };
    const invoke = invocation(environment, workspace);
    expect((await invoke(["user", "set", "--name", "Sergio", "--json"])).exitCode).toBe(0);
    expect((await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ])).exitCode).toBe(0);

    const startup = await invoke(hookArgs("SessionStart"), {
      session_id: "claude_cli_runtime",
      transcript_path: "/private/transcript.jsonl",
      cwd: workspace,
      hook_event_name: "SessionStart",
      source: "startup",
      model: "private-model",
    });
    expect(startup.exitCode, startup.stderr).toBe(0);
    expect(JSON.parse(startup.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: expect.stringContaining("Commons preflight complete"),
      },
    });

    const before = await invoke(hookArgs("PreToolUse"), {
      session_id: "claude_cli_runtime",
      transcript_path: "/private/transcript.jsonl",
      cwd: workspace,
      hook_event_name: "PreToolUse",
      prompt_id: "prompt_cli_runtime",
      tool_name: "Write",
      tool_use_id: "tool_cli_runtime",
      tool_input: {
        file_path: join(workspace, "src", "index.ts"),
        content: "must not persist",
      },
    });
    expect(before.exitCode, before.stderr).toBe(0);
    expect(JSON.parse(before.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: expect.stringContaining("epoch 1"),
      },
    });

    const paths = createCommonsPaths(environment);
    let local = openLocalStore({paths});
    let coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    const [initialAgent] = coordinator.listAgents();
    const [initialLease] = coordinator.listLeases(true);
    expect(initialAgent).toMatchObject({runtime: "claude-code", status: "busy"});
    expect(initialLease).toMatchObject({fencing_epoch: 1});
    local.close();

    const after = await invoke(hookArgs("PostToolUse"), {
      session_id: "claude_cli_runtime",
      transcript_path: "/private/transcript.jsonl",
      cwd: workspace,
      hook_event_name: "PostToolUse",
      prompt_id: "prompt_cli_runtime",
      tool_name: "Write",
      tool_use_id: "tool_cli_runtime",
      tool_input: {file_path: join(workspace, "src", "index.ts")},
      tool_response: {content: "must not persist"},
    });
    expect(after.exitCode).toBe(0);
    expect(JSON.parse(after.stdout)).toEqual({});

    const stopped = await invoke(hookArgs("Stop"), {
      session_id: "claude_cli_runtime",
      transcript_path: "/private/transcript.jsonl",
      cwd: workspace,
      hook_event_name: "Stop",
      prompt_id: "prompt_cli_runtime",
      last_assistant_message: "must not persist",
    });
    expect(stopped.exitCode).toBe(0);
    expect(JSON.parse(stopped.stdout)).toEqual({});
    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listAgents()).toContainEqual(expect.objectContaining({status: "idle"}));
    expect(coordinator.listLeases(true)).toHaveLength(1);
    local.close();

    for (const source of ["resume", "resume"] as const) {
      const resumed = await invoke(hookArgs("SessionStart"), {
        session_id: "claude_cli_runtime",
        transcript_path: "/private/transcript.jsonl",
        cwd: workspace,
        hook_event_name: "SessionStart",
        source,
      });
      expect(resumed.exitCode, resumed.stderr).toBe(0);
      expect(JSON.parse(resumed.stdout)).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: expect.stringContaining("Commons preflight complete"),
        },
      });
    }

    const advisoryEnd = await invoke(hookArgs("SessionEnd"), {
      session_id: "claude_cli_runtime",
      transcript_path: "/private/transcript.jsonl",
      cwd: workspace,
      hook_event_name: "SessionEnd",
      reason: "prompt_input_exit",
    });
    expect(advisoryEnd.exitCode).toBe(0);
    expect(JSON.parse(advisoryEnd.stdout)).toEqual({});

    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    const [resumedAgent] = coordinator.listAgents();
    const [resumedLease] = coordinator.listLeases(true);
    expect(resumedAgent?.agent_id).toBe(initialAgent?.agent_id);
    expect(resumedLease?.lease_id).toBe(initialLease?.lease_id);
    expect(resumedLease?.fencing_epoch).toBe(initialLease?.fencing_epoch);
    local.close();

    const scope = createScopeManager({paths}).resolve(workspace);
    const sessionKey = {
      runtime: "claude-code",
      session_id: "claude_cli_runtime",
      workspace: scope.workspace,
    } as const;
    expect(initialAgent).toBeDefined();
    expect(initialLease).toBeDefined();
    const released = await invoke([
      "lease", "release", initialLease?.lease_id ?? "", "--agent", initialAgent?.agent_id ?? "",
      "--fencing-epoch", String(initialLease?.fencing_epoch ?? 0), "--json",
    ]);
    expect(released.exitCode, released.stderr).toBe(0);
    const state = openRuntimeHookStateStore({paths});
    expect(state.beginSessionCleanup(sessionKey)).toBe("cleaning");
    for (const owned of state.listSessionLeases(sessionKey)) {
      expect(state.deleteSessionLease(owned)).toBe(true);
    }
    expect(state.completeSessionCleanup(sessionKey)).toBe("closed");
    state.close();

    const rejected = await invoke(hookArgs("SessionStart"), {
      session_id: "claude_cli_runtime",
      transcript_path: "/private/transcript.jsonl",
      cwd: workspace,
      hook_event_name: "SessionStart",
      source: "resume",
    });
    expect(rejected.exitCode).toBe(0);
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringContaining(
          "Commons preflight is not current (claude_session_requires_new_session)",
        ),
      },
    });
  });

  it("rechecks the same protected call after a disabled workspace is enrolled", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const commonsHome = join(root, "commons-home");
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, "src"), {recursive: true});
    const environment = {HOME: home, COMMONS_HOME: commonsHome, PATH: ""};
    const invoke = invocation(environment, workspace);
    expect((await invoke(["user", "set", "--name", "Sergio", "--json"])).exitCode).toBe(0);
    expect((await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "disabled", "--json",
    ])).exitCode).toBe(0);
    const protectedCall = {
      session_id: "claude_cli_enrollment",
      transcript_path: null,
      cwd: workspace,
      hook_event_name: "PreToolUse",
      prompt_id: "prompt_cli_enrollment",
      tool_name: "Write",
      tool_use_id: "tool_cli_enrollment",
      tool_input: {file_path: join(workspace, "src", "enrolled.ts"), content: "private"},
    };
    const disabled = await invoke(hookArgs("PreToolUse"), protectedCall);
    expect(disabled.exitCode).toBe(0);
    expect(JSON.parse(disabled.stdout)).toEqual({});

    expect((await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ])).exitCode).toBe(0);
    const enrolled = await invoke(hookArgs("PreToolUse"), protectedCall);
    expect(enrolled.exitCode, enrolled.stderr).toBe(0);
    expect(JSON.parse(enrolled.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: expect.stringContaining("epoch 1"),
      },
    });

    const paths = createCommonsPaths(environment);
    const local = openLocalStore({paths});
    const coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listAgents()).toHaveLength(1);
    expect(coordinator.listLeases(true)).toContainEqual(expect.objectContaining({
      fencing_epoch: 1,
      resource_id: expect.stringContaining("src/enrolled.ts"),
    }));
    local.close();
  });

  it("isolates parallel Claude subagents and releases only the stopped holder", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const commonsHome = join(root, "commons-home");
    const workspace = join(root, "workspace");
    const sharedPath = join(workspace, "src", "shared.ts");
    const betaOnlyPath = join(workspace, "src", "beta-only.ts");
    mkdirSync(join(workspace, "src"), {recursive: true});
    const environment = {
      HOME: home,
      CLAUDE_CONFIG_DIR: join(root, "claude-config"),
      COMMONS_HOME: commonsHome,
      PATH: "",
    };
    const invoke = invocation(environment, workspace);
    expect((await invoke(["user", "set", "--name", "Sergio", "--json"])).exitCode).toBe(0);
    expect((await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ])).exitCode).toBe(0);

    for (const agentId of ["worker-alpha", "worker-beta"]) {
      const started = await invoke(hookArgs("SubagentStart"), {
        session_id: "claude_parent_session",
        transcript_path: "/private/parent.jsonl",
        cwd: workspace,
        hook_event_name: "SubagentStart",
        agent_id: agentId,
        agent_type: "general-purpose",
      });
      expect(started.exitCode, started.stderr).toBe(0);
      expect(JSON.parse(started.stdout)).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "SubagentStart",
          additionalContext: expect.stringContaining("Commons preflight complete"),
        },
      });
    }

    const protectedCall = (agentId: string, toolUseId: string) => ({
      session_id: "claude_parent_session",
      transcript_path: "/private/parent.jsonl",
      cwd: workspace,
      hook_event_name: "PreToolUse",
      prompt_id: "prompt_parallel",
      agent_id: agentId,
      agent_type: "general-purpose",
      tool_name: "Write",
      tool_use_id: toolUseId,
      tool_input: {file_path: sharedPath, content: "must not persist"},
    });
    const alpha = await invoke(
      hookArgs("PreToolUse"),
      protectedCall("worker-alpha", "tool_alpha"),
    );
    expect(alpha.exitCode, alpha.stderr).toBe(0);
    expect(JSON.parse(alpha.stdout)).toMatchObject({
      hookSpecificOutput: {additionalContext: expect.stringContaining("epoch 1")},
    });

    const betaDenied = await invoke(
      hookArgs("PreToolUse"),
      protectedCall("worker-beta", "tool_beta_denied"),
    );
    expect(betaDenied.exitCode, betaDenied.stderr).toBe(0);
    expect(JSON.parse(betaDenied.stdout)).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("currently holds a conflicting lease"),
      },
    });

    const betaIndependent = await invoke(hookArgs("PreToolUse"), {
      ...protectedCall("worker-beta", "tool_beta_independent"),
      tool_input: {file_path: betaOnlyPath, content: "must not persist"},
    });
    expect(betaIndependent.exitCode, betaIndependent.stderr).toBe(0);
    expect(JSON.parse(betaIndependent.stdout)).toMatchObject({
      hookSpecificOutput: {additionalContext: expect.stringContaining("epoch 1")},
    });

    const paths = createCommonsPaths(environment);
    let local = openLocalStore({paths});
    let coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listAgents()).toHaveLength(2);
    const activeBeforeStop = coordinator.listLeases(true);
    expect(activeBeforeStop).toHaveLength(2);
    const alphaLease = activeBeforeStop.find((lease) => lease.resource_id.includes("shared.ts"));
    const betaIndependentLease = activeBeforeStop.find(
      (lease) => lease.resource_id.includes("beta-only.ts"),
    );
    expect(alphaLease).toBeDefined();
    expect(betaIndependentLease).toBeDefined();
    const alphaAgentId = alphaLease?.holder_agent_id;
    const betaAgentId = betaIndependentLease?.holder_agent_id;
    expect(alphaAgentId).toBeDefined();
    expect(betaAgentId).toBeDefined();
    expect(betaAgentId).not.toBe(alphaAgentId);
    local.close();

    const stopped = await invoke(hookArgs("SubagentStop"), {
      session_id: "claude_parent_session",
      transcript_path: "/private/parent.jsonl",
      cwd: workspace,
      hook_event_name: "SubagentStop",
      agent_id: "worker-alpha",
      agent_type: "general-purpose",
      agent_transcript_path: "/private/subagents/worker-alpha.jsonl",
      last_assistant_message: "must not persist",
      stop_hook_active: false,
    });
    expect(stopped.exitCode, stopped.stderr).toBe(0);
    expect(JSON.parse(stopped.stdout)).toEqual({});

    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listLeases(true)).toEqual([
      expect.objectContaining({
        lease_id: betaIndependentLease?.lease_id,
        holder_agent_id: betaAgentId,
        fencing_epoch: betaIndependentLease?.fencing_epoch,
      }),
    ]);
    local.close();

    const betaGranted = await invoke(
      hookArgs("PreToolUse"),
      protectedCall("worker-beta", "tool_beta_granted"),
    );
    expect(betaGranted.exitCode, betaGranted.stderr).toBe(0);
    expect(JSON.parse(betaGranted.stdout)).toMatchObject({
      hookSpecificOutput: {additionalContext: expect.stringContaining("epoch 2")},
    });

    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.showAgent(alphaAgentId ?? "")).toMatchObject({status: "offline"});
    expect(coordinator.showAgent(betaAgentId ?? "")).toMatchObject({status: "busy"});
    expect(coordinator.listLeases(true)).toHaveLength(2);
    expect(coordinator.listLeases(true)).toContainEqual(expect.objectContaining({
      lease_id: betaIndependentLease?.lease_id,
      holder_agent_id: betaAgentId,
      fencing_epoch: betaIndependentLease?.fencing_epoch,
    }));
    expect(coordinator.listLeases(true)).toContainEqual(expect.objectContaining({
      holder_agent_id: betaAgentId,
      fencing_epoch: 2,
    }));
    local.close();
  });

  it("returns native denial for malformed pre-tool input and rejects malformed SessionEnd", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(workspace, {recursive: true});
    const invoke = invocation({
      HOME: join(root, "home"),
      COMMONS_HOME: join(root, "commons-home"),
      PATH: "",
    }, workspace);
    const invalid = await invoke(hookArgs("PreToolUse"), {
      session_id: "claude_invalid",
      cwd: workspace,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
    });
    expect(invalid.exitCode).toBe(0);
    expect(JSON.parse(invalid.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("runtime_hook_invalid"),
      },
    });

    const missingEvent = await invoke(hookArgs("PreToolUse"), {
      session_id: "claude_missing_event",
      cwd: workspace,
      prompt_id: "prompt_missing_event",
      tool_name: "Write",
      tool_use_id: "tool_missing_event",
      tool_input: {file_path: join(workspace, "missing.ts")},
    });
    expect(missingEvent.exitCode).toBe(0);
    expect(JSON.parse(missingEvent.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("runtime_hook_invalid"),
      },
    });

    const mismatchedEvent = await invoke(hookArgs("PreToolUse"), {
      session_id: "claude_mismatched_event",
      cwd: workspace,
      hook_event_name: "PostToolUse",
      prompt_id: "prompt_mismatched_event",
      tool_name: "Write",
      tool_use_id: "tool_mismatched_event",
      tool_input: {file_path: join(workspace, "mismatched.ts")},
      tool_response: {content: "must not persist"},
    });
    expect(mismatchedEvent.exitCode).toBe(0);
    expect(JSON.parse(mismatchedEvent.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("runtime_hook_event_mismatch"),
      },
    });

    const invalidJson = await invoke(hookArgs("PreToolUse"), "{not-json");
    expect(invalidJson.exitCode).toBe(0);
    expect(JSON.parse(invalidJson.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("runtime_hook_invalid_json"),
      },
    });

    const oversized = await invoke(hookArgs("PreToolUse"), JSON.stringify({
      padding: "x".repeat(1_048_576),
      session_id: "claude_oversized",
      cwd: workspace,
      hook_event_name: "PreToolUse",
      prompt_id: "prompt_oversized",
      tool_name: "Bash",
      tool_use_id: "tool_oversized",
      tool_input: {command: "git status"},
    }));
    expect(oversized.exitCode).toBe(0);
    expect(JSON.parse(oversized.stdout)).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("runtime_hook_input_too_large"),
      },
    });

    const invalidEnd = await invoke(hookArgs("SessionEnd"), {
      session_id: "claude_invalid_end",
      cwd: workspace,
      hook_event_name: "SessionEnd",
      reason: "unsupported",
    });
    expect(invalidEnd.exitCode).toBe(1);
    expect(JSON.parse(invalidEnd.stdout)).toMatchObject({
      error_code: "runtime_hook_invalid",
      remediation: expect.stringContaining("No automatic cleanup was attempted"),
    });
    expect(invalidEnd.stderr).toBe("");

    const missingExpectedEvent = await invoke([
      "--json",
      "runtime",
      "hook",
      "--target",
      "claude-code",
      "--managed-by",
      "commons-runtime-claude-v1",
    ], {
      session_id: "claude_missing_expected",
      cwd: workspace,
      hook_event_name: "PreToolUse",
      prompt_id: "prompt_missing_expected",
      tool_name: "Write",
      tool_use_id: "tool_missing_expected",
      tool_input: {file_path: join(workspace, "missing-expected.ts")},
    });
    expect(missingExpectedEvent.exitCode).toBe(2);
    expect(missingExpectedEvent.stderr).toContain(
      "the following arguments are required: --expected-event",
    );
  });
});
