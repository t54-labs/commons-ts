import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {createCommonsPaths, createIdentityProfileStore} from "../src/config/index.js";
import {createLocalCoordinator} from "../src/local/index.js";
import {CLINE_RUNTIME_HOOK_EVENTS} from "../src/runtime-adapters/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

interface Invocation {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-cli-runtime-cline-"));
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
    "cline",
    "--managed-by",
    "commons-runtime-cline-v1",
    "--expected-event",
    event,
  ];
}

function common(workspace: string, event: string, agent = "native-main-agent") {
  return {
    clineVersion: "3.0.51",
    hookName: event,
    timestamp: "2026-08-08T01:30:00.000Z",
    taskId: "native-task-123",
    sessionContext: {rootSessionId: "native-root-123"},
    workspaceRoots: [workspace],
    userId: "private-user",
    agent_id: agent,
    parent_agent_id: null,
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Cline runtime CLI", () => {
  it("installs, inspects, and removes canonical hooks under CLINE_DIR", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const cline = join(root, "custom-cline-config");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, {recursive: true});
    const invoke = invocation({
      HOME: home,
      CLINE_DIR: cline,
      COMMONS_HOME: join(root, "commons-home"),
      PATH: "",
    }, workspace);

    const installed = await invoke([
      "runtime", "install", "--target", "cline", "--scope", "user", "--json",
    ]);
    expect(installed.exitCode, installed.stderr).toBe(0);
    expect(JSON.parse(installed.stdout)).toMatchObject({
      ok: true,
      target: "cline",
      scope: "user",
      path: join(cline, "hooks"),
      configured: true,
      up_to_date: true,
      owned_handler_count: CLINE_RUNTIME_HOOK_EVENTS.length,
      missing_events: [],
      requires_restart: true,
      requires_trust: false,
      host_failure_policy: "fail-open",
    });
    const status = await invoke([
      "runtime", "status", "--target", "cline", "--scope", "user", "--json",
    ]);
    expect(status.exitCode, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({configured: true, up_to_date: true});
    const uninstalled = await invoke([
      "runtime", "uninstall", "--target", "cline", "--scope", "user", "--json",
    ]);
    expect(uninstalled.exitCode, uninstalled.stderr).toBe(0);
    expect(JSON.parse(uninstalled.stdout)).toMatchObject({
      configured: false,
      removed_handler_count: CLINE_RUNTIME_HOOK_EVENTS.length,
    });
  });

  it("installs, inspects, and removes project-local hooks", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(workspace, {recursive: true});
    const invoke = invocation({
      HOME: join(root, "home"),
      COMMONS_HOME: join(root, "commons-home"),
      PATH: "",
    }, workspace);
    const location = join(workspace, ".cline", "hooks");

    const installed = await invoke([
      "runtime", "install", "--target", "cline", "--scope", "project", "--json",
    ]);
    expect(installed.exitCode, installed.stderr).toBe(0);
    expect(JSON.parse(installed.stdout)).toMatchObject({
      configured: true,
      up_to_date: true,
      scope: "project",
      path: location,
      requires_trust: true,
    });
    const status = await invoke([
      "runtime", "status", "--target", "cline", "--scope", "project", "--json",
    ]);
    expect(status.exitCode, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      configured: true,
      up_to_date: true,
      scope: "project",
      path: location,
    });
    const removed = await invoke([
      "runtime", "uninstall", "--target", "cline", "--scope", "project", "--json",
    ]);
    expect(removed.exitCode, removed.stderr).toBe(0);
    expect(JSON.parse(removed.stdout)).toMatchObject({
      configured: false,
      removed_handler_count: CLINE_RUNTIME_HOOK_EVENTS.length,
    });
  });

  it("closes detached startup and resume races at the blocking pre-tool boundary", async () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const commonsHome = join(root, "commons-home");
    const workspace = join(root, "workspace");
    const protectedPath = join(workspace, "src", "index.ts");
    mkdirSync(join(workspace, "src"), {recursive: true});
    const environment = {
      HOME: home,
      CLINE_DIR: join(root, "cline-config"),
      COMMONS_HOME: commonsHome,
      PATH: "",
    };
    const invoke = invocation(environment, workspace);
    expect((await invoke(["user", "set", "--name", "Sergio", "--json"])).exitCode).toBe(0);
    expect((await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ])).exitCode).toBe(0);

    const firstTool = {
      ...common(workspace, "tool_call"),
      iteration: 1,
      tool_call: {
        id: "native-call-1",
        name: "write_to_file",
        input: {path: protectedPath, content: "SECRET CONTENT"},
      },
    };
    const beforeStartupCompletes = await invoke(hookArgs("tool_call"), firstTool);
    expect(beforeStartupCompletes.exitCode, beforeStartupCompletes.stderr).toBe(0);
    expect(JSON.parse(beforeStartupCompletes.stdout)).toMatchObject({
      contextModification: expect.stringContaining("epoch 1"),
    });
    const retriedFirstTool = await invoke(hookArgs("tool_call"), {
      ...firstTool,
      timestamp: "2026-08-08T01:30:30.000Z",
    });
    expect(retriedFirstTool.exitCode, retriedFirstTool.stderr).toBe(0);
    expect(JSON.parse(retriedFirstTool.stdout)).toMatchObject({
      contextModification: expect.stringContaining("epoch 1"),
    });

    const paths = createCommonsPaths(environment);
    let local = openLocalStore({paths});
    let coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    const [agent] = coordinator.listAgents();
    expect(agent).toMatchObject({runtime: "cline", status: "busy"});
    expect(coordinator.listLeases(true)).toContainEqual(expect.objectContaining({
      resource_id: expect.stringContaining("src/index.ts"),
      fencing_epoch: 1,
    }));
    local.close();

    const turnEnded = await invoke(hookArgs("agent_end"), {
      ...common(workspace, "agent_end"),
      timestamp: "2026-08-08T01:30:45.000Z",
      iteration: 1,
      turn: {outputText: "SECRET OUTPUT"},
      taskComplete: {taskMetadata: {}},
    });
    expect(turnEnded.exitCode, turnEnded.stderr).toBe(0);
    expect(JSON.parse(turnEnded.stdout)).toEqual({});
    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listLeases(true)).toHaveLength(1);
    expect(coordinator.listAgents()).toContainEqual(expect.objectContaining({status: "idle"}));
    local.close();

    const completed = await invoke(hookArgs("session_shutdown"), {
      ...common(workspace, "session_shutdown"),
      timestamp: "2026-08-08T01:31:00.000Z",
      iteration: 1,
      reason: "test-owned causal shutdown",
    });
    expect(completed.exitCode, completed.stderr).toBe(0);
    expect(JSON.parse(completed.stdout)).toEqual({});
    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listLeases(true)).toHaveLength(0);
    expect(coordinator.listAgents()).toContainEqual(expect.objectContaining({status: "offline"}));
    local.close();

    const beforeResumeCompletes = await invoke(hookArgs("tool_call"), {
      ...firstTool,
      timestamp: "2026-08-08T01:32:00.000Z",
      iteration: 2,
      agent_id: "native-main-agent-after-process-restart",
      tool_call: {...firstTool.tool_call, id: "native-call-2"},
    });
    expect(beforeResumeCompletes.exitCode, beforeResumeCompletes.stderr).toBe(0);
    expect(JSON.parse(beforeResumeCompletes.stdout)).toMatchObject({
      contextModification: expect.stringContaining("epoch 2"),
    });
    local = openLocalStore({paths});
    coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listAgents()).toContainEqual(expect.objectContaining({
      agent_id: agent?.agent_id,
      status: "busy",
    }));
    expect(coordinator.listLeases(true)).toContainEqual(expect.objectContaining({
      fencing_epoch: 2,
    }));
    local.close();
    expect(Buffer.concat(readTree(commonsHome)).toString("utf8")).not.toContain("SECRET");
  });

  it("isolates parallel Cline Agents and returns native cancellation on conflict", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    const protectedPath = join(workspace, "shared.ts");
    mkdirSync(workspace, {recursive: true});
    const environment = {
      HOME: join(root, "home"),
      COMMONS_HOME: join(root, "commons-home"),
      PATH: "",
    };
    const invoke = invocation(environment, workspace);
    await invoke(["user", "set", "--name", "Sergio", "--json"]);
    await invoke([
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ]);
    const tool = (agent: string, call: string, taskId: string) => ({
      ...common(workspace, "tool_call", agent),
      taskId,
      sessionContext: {rootSessionId: "native-root-123"},
      iteration: 1,
      tool_call: {id: call, name: "write_to_file", input: {path: protectedPath}},
    });
    expect(JSON.parse((await invoke(
      hookArgs("tool_call"),
      tool("native-a", "call-a", "native-task-a"),
    )).stdout))
      .toMatchObject({contextModification: expect.stringContaining("epoch 1")});
    expect(JSON.parse((await invoke(
      hookArgs("tool_call"),
      tool("native-b", "call-b", "native-task-b"),
    )).stdout))
      .toMatchObject({cancel: true, errorMessage: expect.stringContaining("lease")});

    const paths = createCommonsPaths(environment);
    const local = openLocalStore({paths});
    const coordinator = createLocalCoordinator({
      store: local,
      identity: createIdentityProfileStore({paths, environment}),
    });
    expect(coordinator.listAgents()).toHaveLength(2);
    local.close();
  });

  it("binds the expected native event and fails malformed protected input closed", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(workspace, {recursive: true});
    const invoke = invocation({
      HOME: join(root, "home"),
      COMMONS_HOME: join(root, "commons-home"),
      PATH: "",
    }, workspace);
    const relabelled = await invoke(hookArgs("tool_call"), common(workspace, "prompt_submit"));
    expect(relabelled.exitCode, relabelled.stderr).toBe(0);
    expect(JSON.parse(relabelled.stdout)).toMatchObject({cancel: true});
    const malformed = await invoke(hookArgs("tool_call"), "{not json");
    expect(malformed.exitCode, malformed.stderr).toBe(0);
    expect(JSON.parse(malformed.stdout)).toMatchObject({cancel: true});
  });
});
