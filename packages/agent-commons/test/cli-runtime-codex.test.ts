import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
import {openRuntimeHookStateStore} from "../src/runtime-adapters/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

interface Invocation {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-cli-runtime-codex-"));
  temporaryDirectories.push(root);
  return root;
}

function readTree(root: string): Buffer[] {
  const contents: Buffer[] = [];
  for (const entry of readdirSync(root, {withFileTypes: true})) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) contents.push(...readTree(path));
    else if (entry.isFile()) contents.push(readFileSync(path));
  }
  return contents;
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
      ...(stdin === undefined ? {} : {stdin: async () => JSON.stringify(stdin)}),
    });
    return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Codex runtime CLI", () => {
  it("installs and reports opt-in user hooks without replacing unrelated hooks", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const codex = join(home, ".codex");
    mkdirSync(codex, {recursive: true});
    mkdirSync(workspace, {recursive: true});
    writeFileSync(join(codex, "hooks.json"), JSON.stringify({
      hooks: {PreToolUse: [{matcher: "Bash", hooks: [{type: "command", command: "echo keep"}]}]},
    }), "utf8");
    const invoke = invocation({
      HOME: home,
      COMMONS_HOME: join(root, "commons-home"),
      PATH: "",
    }, workspace);

    const installed = await invoke([
      "runtime", "install", "--target", "codex", "--scope", "user", "--json",
    ]);
    expect(installed.exitCode).toBe(0);
    expect(JSON.parse(installed.stdout)).toMatchObject({
      ok: true,
      target: "codex",
      scope: "user",
      configured: true,
      up_to_date: true,
      requires_trust: true,
    });
    expect(readFileSync(join(codex, "hooks.json"), "utf8")).toContain("echo keep");
    const status = await invoke(["runtime", "status", "--target", "codex", "--json"]);
    expect(JSON.parse(status.stdout)).toMatchObject({configured: true, up_to_date: true});
    const uninstalled = await invoke([
      "runtime", "uninstall", "--target", "codex", "--scope", "user", "--json",
    ]);
    expect(uninstalled.exitCode).toBe(0);
    expect(JSON.parse(uninstalled.stdout)).toMatchObject({
      ok: true,
      configured: false,
      removed_handler_count: 7,
    });
    const remaining = readFileSync(join(codex, "hooks.json"), "utf8");
    expect(remaining).toContain("echo keep");
    expect(remaining).not.toContain("commons-runtime-codex-v1");
  });

  it("runs startup, fenced pre-tool, idle, and repeated resume through production services", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const commonsHome = join(root, "commons-home");
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, "src"), {recursive: true});
    const environment = {HOME: home, COMMONS_HOME: commonsHome, PATH: ""};
    const invoke = invocation(environment, workspace);
    expect((await invoke(["user", "set", "--name", "Sergio", "--json"])).exitCode).toBe(0);
    expect((await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ])).exitCode).toBe(0);

    const startup = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_cli_runtime",
      transcript_path: null,
      cwd: workspace,
      hook_event_name: "SessionStart",
      source: "startup",
    });
    expect(startup.exitCode).toBe(0);
    expect(JSON.parse(startup.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: expect.stringContaining("Commons preflight complete"),
      },
    });
    expect(JSON.parse(startup.stdout).hookSpecificOutput.additionalContext)
      .toContain("Agent ID: agent_");

    const patchCommand = [
      "*** Begin Patch",
      "*** Update File: src/index.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    const guarded = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_cli_runtime",
      transcript_path: null,
      cwd: workspace,
      hook_event_name: "PreToolUse",
      turn_id: "turn_cli_runtime",
      tool_name: "apply_patch",
      tool_use_id: "call_cli_runtime",
      tool_input: {command: patchCommand},
    });
    expect(guarded.exitCode).toBe(0);
    expect(JSON.parse(guarded.stdout)).toMatchObject({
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
    const [lease] = coordinator.listLeases(true);
    const [agent] = coordinator.listAgents();
    expect(lease).toBeDefined();
    expect(agent).toMatchObject({runtime: "codex", status: "busy"});
    local.close();

    const scope = createScopeManager({paths}).resolve(workspace);
    const sessionKey = {
      runtime: "codex",
      session_id: "thr_cli_runtime",
      workspace: scope.workspace,
    } as const;
    const ended = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_cli_runtime",
      transcript_path: null,
      cwd: workspace,
      hook_event_name: "SessionEnd",
      reason: "other",
    });
    expect(ended.exitCode).toBe(0);
    expect(JSON.parse(ended.stdout)).toEqual({});

    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listLeases(true)).toHaveLength(1);
    expect(coordinator.listAgents()).toContainEqual(expect.objectContaining({status: "busy"}));
    local.close();
    let state = openRuntimeHookStateStore({paths});
    expect(state.sessionLifecycleState(sessionKey)).toBe("active");
    state.close();

    const stopped = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_cli_runtime",
      transcript_path: null,
      cwd: workspace,
      hook_event_name: "Stop",
      turn_id: "turn_cli_runtime",
      stop_hook_active: false,
      last_assistant_message: "must not persist",
    });
    expect(stopped.exitCode).toBe(0);
    expect(JSON.parse(stopped.stdout)).toEqual({});
    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listLeases(true)).toHaveLength(1);
    expect(coordinator.listAgents()).toContainEqual(expect.objectContaining({status: "idle"}));
    local.close();

    for (const cycle of [1, 2]) {
      const resumed = await invoke([
        "--json", "runtime", "hook", "--target", "codex", "--managed-by",
        "commons-runtime-codex-v1",
      ], {
        session_id: "thr_cli_runtime",
        transcript_path: null,
        cwd: workspace,
        hook_event_name: "SessionStart",
        source: "resume",
      });
      expect(resumed.exitCode, `cycle ${String(cycle)}: ${resumed.stderr}`).toBe(0);
      expect(JSON.parse(resumed.stdout)).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: expect.stringContaining("Commons preflight complete"),
        },
      });
      state = openRuntimeHookStateStore({paths});
      expect(state.sessionLifecycleState(sessionKey)).toBe("active");
      state.close();
    }

    const revalidated = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_cli_runtime",
      transcript_path: null,
      cwd: workspace,
      hook_event_name: "PreToolUse",
      turn_id: "turn_cli_runtime",
      tool_name: "apply_patch",
      tool_use_id: "call_cli_runtime",
      tool_input: {command: patchCommand},
    });
    expect(revalidated.exitCode).toBe(0);
    expect(JSON.parse(revalidated.stdout).hookSpecificOutput.additionalContext)
      .toContain("epoch 1");

    expect(lease).toBeDefined();
    expect(agent).toBeDefined();
    const released = await invoke([
      "lease", "release", lease?.lease_id ?? "", "--agent", agent?.agent_id ?? "",
      "--fencing-epoch", String(lease?.fencing_epoch ?? 0), "--json",
    ]);
    expect(released.exitCode, released.stderr).toBe(0);
    state = openRuntimeHookStateStore({paths});
    expect(state.beginSessionCleanup(sessionKey)).toBe("cleaning");
    for (const owned of state.listSessionLeases(sessionKey)) {
      expect(state.deleteSessionLease(owned)).toBe(true);
    }
    expect(state.completeSessionCleanup(sessionKey)).toBe("closed");
    state.close();
    const rejectedResume = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_cli_runtime",
      transcript_path: null,
      cwd: workspace,
      hook_event_name: "SessionStart",
      source: "resume",
    });
    expect(rejectedResume.exitCode, rejectedResume.stderr).toBe(0);
    expect(JSON.parse(rejectedResume.stdout)).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringContaining(
          "Commons preflight is not current (codex_session_requires_new_session)",
        ),
      },
    });
    state = openRuntimeHookStateStore({paths});
    expect(state.sessionLifecycleState(sessionKey)).toBe("closed");
    state.close();
  });

  it("does not persist native prompt, transcript, model, or tool content", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const commonsHome = join(root, "commons-home");
    const workspace = join(root, "workspace");
    const marker = "CODEX_PRIVATE_MARKER_4f419f075dc7";
    mkdirSync(join(workspace, "src"), {recursive: true});
    const environment = {HOME: home, COMMONS_HOME: commonsHome, PATH: ""};
    const invoke = invocation(environment, workspace);
    expect((await invoke(["user", "set", "--name", "Sergio", "--json"])).exitCode).toBe(0);
    expect((await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ])).exitCode).toBe(0);

    const common = {
      session_id: "thr_cli_privacy",
      transcript_path: `/private/${marker}.jsonl`,
      cwd: workspace,
      model: marker,
    };
    const outputs: Invocation[] = [];
    outputs.push(await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {...common, hook_event_name: "SessionStart", source: "startup"}));
    outputs.push(await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      ...common,
      hook_event_name: "UserPromptSubmit",
      turn_id: "turn_cli_privacy",
      prompt: marker,
    }));
    outputs.push(await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      ...common,
      hook_event_name: "PreToolUse",
      turn_id: "turn_cli_privacy",
      tool_name: "apply_patch",
      tool_use_id: "call_cli_privacy",
      tool_input: {
        command: [
          "*** Begin Patch",
          "*** Update File: src/private.ts",
          "@@",
          `+export const value = \"${marker}\";`,
          "*** End Patch",
        ].join("\n"),
        token: marker,
      },
    }));
    outputs.push(await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      ...common,
      hook_event_name: "PostToolUse",
      turn_id: "turn_cli_privacy",
      tool_name: "apply_patch",
      tool_use_id: "call_cli_privacy",
      tool_input: {command: marker},
      tool_response: {content: marker},
    }));
    outputs.push(await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      ...common,
      hook_event_name: "Stop",
      turn_id: "turn_cli_privacy",
      stop_hook_active: false,
      last_assistant_message: marker,
    }));

    expect(outputs.every((output) => output.exitCode === 0)).toBe(true);
    expect(outputs.map((output) => `${output.stdout}\n${output.stderr}`).join("\n"))
      .not.toContain(marker);
    expect(Buffer.concat(readTree(commonsHome)).includes(Buffer.from(marker))).toBe(false);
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
      session_id: "thr_cli_enrollment",
      transcript_path: null,
      cwd: workspace,
      hook_event_name: "PreToolUse",
      turn_id: "turn_cli_enrollment",
      tool_name: "apply_patch",
      tool_use_id: "call_cli_enrollment",
      tool_input: {
        command: [
          "*** Begin Patch",
          "*** Update File: src/enrolled.ts",
          "@@",
          "+export const enrolled = true;",
          "*** End Patch",
        ].join("\n"),
      },
    };
    const disabled = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], protectedCall);
    expect(disabled.exitCode).toBe(0);
    expect(JSON.parse(disabled.stdout)).toEqual({});

    expect((await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ])).exitCode).toBe(0);
    const enrolled = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], protectedCall);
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

  it("returns a native denial for malformed pre-tool input", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(workspace, {recursive: true});
    const invoke = invocation({
      HOME: join(root, "home"),
      COMMONS_HOME: join(root, "commons-home"),
      PATH: "",
    }, workspace);
    const result = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_invalid",
      cwd: workspace,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("runtime_hook_invalid"),
      },
    });

    const oversized = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_oversized",
      cwd: workspace,
      hook_event_name: "PreToolUse",
      turn_id: "turn_oversized",
      tool_name: "Bash",
      tool_use_id: "call_oversized",
      tool_input: {command: "x".repeat(1_048_576)},
    });
    expect(JSON.parse(oversized.stdout)).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("runtime_hook_input_too_large"),
      },
    });

    const invalidEnd = await invoke([
      "--json", "runtime", "hook", "--target", "codex", "--managed-by",
      "commons-runtime-codex-v1",
    ], {
      session_id: "thr_invalid_end",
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
  });
});
