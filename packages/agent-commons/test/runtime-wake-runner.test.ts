import {existsSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {CommonsError} from "../src/contracts/index.js";
import {
  createRuntimeWakeEnvironment,
  deliverPendingRuntimeWake,
  type RuntimeWakeInvocation,
  type RuntimeWakeInvocationInput,
} from "../src/runtime-adapters/index.js";
import {
  openRuntimeWakeStore,
  type RuntimeWakeStore,
  type RuntimeWakeTarget,
} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-runtime-runner-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  const {rm} = await import("node:fs/promises");
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, {
      force: true,
      recursive: true,
    })),
  );
});

const scope = {
  remote: "default",
  project: "commons-team",
  subscriber: "subscriber_1",
} as const;

function writeScript(workspace: string, name: string, source: string): string {
  const path = join(workspace, name);
  writeFileSync(path, source, "utf8");
  return path;
}

function fakeInvocation(
  script: string,
  options: {timeoutMs?: number; requiresSessionLock?: boolean} = {},
): (input: RuntimeWakeInvocationInput) => RuntimeWakeInvocation {
  return (input) => ({
    runtime: input.runtime,
    capability: input.mode,
    executable: process.execPath,
    argv: [script],
    stdin: "Commons coordination update\n",
    cwd: input.workspace,
    timeout_ms: options.timeoutMs ?? 5_000,
    prompt_contains_message_body: false,
    current_session_wake: false,
    automatic_model_run_requires_opt_in: true,
    requires_session_lock: options.requiresSessionLock ?? input.mode === "session_resume",
  });
}

function seedTarget(options: {
  store: RuntimeWakeStore;
  workspace: string;
  runtime?: RuntimeWakeTarget["runtime"];
  mode?: RuntimeWakeTarget["mode"];
  sessionId?: string;
  messageId?: string;
}): RuntimeWakeTarget {
  const target = options.store.upsertTarget({
    ...scope,
    agent_id: "agent_1",
    runtime: options.runtime ?? "codex",
    mode: options.mode ?? "new_run",
    executable: options.mode === "next_turn" ? null : process.execPath,
    workspace: options.workspace,
    session_id: options.sessionId ?? null,
    timeout_seconds: 30,
  });
  options.store.reconcileUnreadMessages({
    ...scope,
    agent_id: "agent_1",
    event_id: 1,
    message_ids: [options.messageId ?? "msg_1"],
    window_complete: true,
  });
  return target;
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`process ${String(pid)} did not exit`);
}

describe("runtime wake runner", () => {
  it("delivers one coalesced claim through an inert supervised worker", async () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const script = writeScript(workspace, "success.mjs", `
      let input = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => { input += chunk; });
      process.stdin.on("end", () => {
        console.log(JSON.stringify({
          type: "turn.completed",
          accepted: input.includes("Commons coordination update"),
        }));
      });
    `);
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    try {
      seedTarget({store, workspace});
      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 2,
        message_ids: ["msg_1", "msg_2"],
        window_complete: true,
      });
      const result = await deliverPendingRuntimeWake({
        store,
        scope,
        invocationFactory: fakeInvocation(script),
        maintenanceIntervalMs: 25,
      });
      expect(result).toMatchObject({
        outcome: "delivered",
        notification_count: 2,
        error_code: null,
        worker: {
          reason: "completed",
          exit_code: 0,
          output_valid: true,
          stdout_truncated: false,
        },
      });
      expect(store.listNotifications(scope).map((item) => item.state))
        .toEqual(["delivered", "delivered"]);
    } finally {
      store.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "does not invoke a successful wake again after crashing before final settlement",
    async () => {
      const home = temporaryDirectory();
      const workspace = temporaryDirectory();
      const invocations = join(workspace, "invocations.log");
      const model = writeScript(workspace, "successful-model.mjs", `
        const {appendFileSync} = await import("node:fs");
        appendFileSync(${JSON.stringify(invocations)}, "invoked\\n", "utf8");
        console.log(JSON.stringify({type: "turn.completed"}));
      `);
      const harness = writeScript(workspace, "crash-after-execution.mjs", `
        const [{createCommonsPaths}, {deliverPendingRuntimeWake}, {openRuntimeWakeStore}] =
          await Promise.all([
            import(${JSON.stringify(new URL("../dist/config/index.js", import.meta.url).href)}),
            import(${JSON.stringify(new URL("../dist/runtime-adapters/index.js", import.meta.url).href)}),
            import(${JSON.stringify(new URL("../dist/storage/index.js", import.meta.url).href)}),
          ]);
        const scope = {remote: "default", project: "commons-team", subscriber: "subscriber_1"};
        const store = openRuntimeWakeStore({
          paths: createCommonsPaths({COMMONS_HOME: ${JSON.stringify(home)}}),
        });
        store.upsertTarget({
          ...scope,
          agent_id: "agent_1",
          runtime: "codex",
          mode: "new_run",
          executable: process.execPath,
          workspace: ${JSON.stringify(workspace)},
          timeout_seconds: 30,
        });
        store.reconcileUnreadMessages({
          ...scope,
          agent_id: "agent_1",
          event_id: 1,
          message_ids: ["msg_1"],
          window_complete: true,
        });
        await deliverPendingRuntimeWake({
          store: {
            ...store,
            completeExecutedClaim: () => process.exit(86),
          },
          scope,
          invocationFactory: (input) => ({
            runtime: input.runtime,
            capability: input.mode,
            executable: process.execPath,
            argv: [${JSON.stringify(model)}],
            stdin: "Commons coordination update\\n",
            cwd: input.workspace,
            timeout_ms: 5000,
            prompt_contains_message_body: false,
            current_session_wake: false,
            automatic_model_run_requires_opt_in: true,
            requires_session_lock: false,
          }),
        });
        process.exit(2);
      `);

      const crashed = spawnSync(process.execPath, [harness], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(crashed.status, crashed.stderr).toBe(86);
      expect(readFileSync(invocations, "utf8")).toBe("invoked\n");

      const store = openRuntimeWakeStore({
        paths: createCommonsPaths({COMMONS_HOME: home}),
      });
      try {
        expect(await deliverPendingRuntimeWake({
          store,
          scope,
          invocationFactory: fakeInvocation(model),
        })).toMatchObject({outcome: "idle", notification_count: 0});
        expect(readFileSync(invocations, "utf8")).toBe("invoked\n");
        expect(store.listNotifications(scope)[0]).toMatchObject({
          state: "delivered",
          attempt_count: 1,
          executed_at: expect.any(String),
        });
      } finally {
        store.close();
      }
    },
    30_000,
  );

  it("leaves next-turn notifications durable without starting a model", async () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    try {
      seedTarget({store, workspace, mode: "next_turn"});
      expect(await deliverPendingRuntimeWake({store, scope})).toMatchObject({
        outcome: "next_turn",
        claim_id: null,
        notification_count: 1,
        worker: null,
      });
      expect(store.listNotifications(scope)[0]).toMatchObject({state: "pending"});
    } finally {
      store.close();
    }
  });

  it("starts the wrapper and model with an explicit environment allowlist", async () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const observed = join(workspace, "environment.json");
    const script = writeScript(workspace, "environment.mjs", `
      const {writeFileSync} = await import("node:fs");
      writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
        aws: process.env.AWS_SECRET_ACCESS_KEY !== undefined,
        custom: process.env.CUSTOM_PROVIDER_TOKEN === "custom-token",
        nodeOptions: process.env.NODE_OPTIONS !== undefined,
        relay: process.env.COMMONS_RELAY_TOKEN === "relay-token",
      }), "utf8");
      console.log(JSON.stringify({type: "turn.completed"}));
    `);
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    try {
      seedTarget({store, workspace});
      expect(await deliverPendingRuntimeWake({
        store,
        scope,
        invocationFactory: fakeInvocation(script),
        environment: {
          AWS_SECRET_ACCESS_KEY: "do-not-forward",
          COMMONS_RELAY_TOKEN: "relay-token",
          CUSTOM_PROVIDER_TOKEN: "custom-token",
          NODE_OPTIONS: "--require=/definitely/missing.js",
        },
        allowedEnvironmentKeys: ["CUSTOM_PROVIDER_TOKEN"],
      })).toMatchObject({outcome: "delivered"});
      expect(JSON.parse(readFileSync(observed, "utf8"))).toEqual({
        aws: false,
        custom: true,
        nodeOptions: false,
        relay: true,
      });
      expect(() => createRuntimeWakeEnvironment(process.env, ["NODE_OPTIONS"]))
        .toThrowError(expect.objectContaining({code: "unsafe_runtime_wake_environment"}));
    } finally {
      store.close();
    }
  });

  it("does not inherit parent Node preload arguments into the inert wrapper", () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const preloadLog = join(workspace, "preload.log");
    const resultPath = join(workspace, "result.json");
    const preload = writeScript(workspace, "preload.mjs", `
      const {appendFileSync} = await import("node:fs");
      appendFileSync(${JSON.stringify(preloadLog)}, String(process.pid) + "\\n", "utf8");
    `);
    const model = writeScript(workspace, "model.mjs", `
      console.log(JSON.stringify({type: "turn.completed"}));
    `);
    const configUrl = new URL("../dist/config/index.js", import.meta.url).href;
    const runtimeUrl = new URL("../dist/runtime-adapters/index.js", import.meta.url).href;
    const storageUrl = new URL("../dist/storage/index.js", import.meta.url).href;
    const harness = writeScript(workspace, "harness.mjs", `
      const {writeFileSync} = await import("node:fs");
      const [{createCommonsPaths}, {deliverPendingRuntimeWake}, {openRuntimeWakeStore}] =
        await Promise.all([
          import(${JSON.stringify(configUrl)}),
          import(${JSON.stringify(runtimeUrl)}),
          import(${JSON.stringify(storageUrl)}),
        ]);
      const scope = {remote: "default", project: "commons-team", subscriber: "subscriber_1"};
      const store = openRuntimeWakeStore({
        paths: createCommonsPaths({COMMONS_HOME: ${JSON.stringify(home)}}),
      });
      store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        mode: "new_run",
        executable: process.execPath,
        workspace: ${JSON.stringify(workspace)},
        timeout_seconds: 30,
      });
      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 1,
        message_ids: ["msg_1"],
        window_complete: true,
      });
      const result = await deliverPendingRuntimeWake({
        store,
        scope,
        invocationFactory: (input) => ({
          runtime: input.runtime,
          capability: input.mode,
          executable: process.execPath,
          argv: [${JSON.stringify(model)}],
          stdin: "Commons coordination update\\n",
          cwd: input.workspace,
          timeout_ms: 5000,
          prompt_contains_message_body: false,
          current_session_wake: false,
          automatic_model_run_requires_opt_in: true,
          requires_session_lock: false,
        }),
      });
      store.close();
      writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(result), "utf8");
      if (result.outcome !== "delivered") process.exitCode = 1;
    `);
    const processResult = spawnSync(
      process.execPath,
      ["--import", preload, harness],
      {encoding: "utf8", timeout: 15_000},
    );
    expect(processResult.status, processResult.stderr).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({outcome: "delivered"});
    expect(readFileSync(preloadLog, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("releases a fenced session lock after a successful resume", async () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const script = writeScript(workspace, "resume.mjs", `
      process.stdin.resume();
      process.stdin.on("end", () => console.log(JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
      })));
    `);
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    try {
      seedTarget({
        store,
        workspace,
        runtime: "claude-code",
        mode: "session_resume",
        sessionId: "session_1",
      });
      expect(await deliverPendingRuntimeWake({
        store,
        scope,
        invocationFactory: fakeInvocation(script, {requiresSessionLock: true}),
        maintenanceIntervalMs: 25,
      })).toMatchObject({outcome: "delivered", cleanup_error_code: null});
      expect(store.getSessionLock("claude-code", "session_1")).toMatchObject({
        state: "released",
        fencing_epoch: 1,
      });
    } finally {
      store.close();
    }
  });

  it("retains the claim and session lock when process-group termination is unconfirmed", async () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const workerPath = writeScript(workspace, "stuck-worker.mjs", `
      process.on("SIGINT", () => undefined);
      process.on("SIGTERM", () => undefined);
      process.on("message", (message) => {
        if (message?.type === "start") {
          process.send?.({
            type: "result",
            result: {
              reason: "completed",
              exit_code: 0,
              signal: null,
              stdout_bytes: 1,
              stderr_bytes: 0,
              stdout_truncated: false,
              stderr_truncated: false,
              output_valid: true,
            },
          });
        }
      });
      process.send?.({type: "ready"});
      setInterval(() => undefined, 1000);
    `);
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    let workerPid: number | null = null;
    try {
      seedTarget({
        store,
        workspace,
        runtime: "claude-code",
        mode: "session_resume",
        sessionId: "session_stuck",
      });
      expect(await deliverPendingRuntimeWake({
        store,
        scope,
        invocationFactory: fakeInvocation(workerPath, {requiresSessionLock: true}),
        workerPath,
        processGroupKiller: () => undefined,
        terminationGraceMs: 10,
        workerHardStopTimeoutMs: 20,
      })).toMatchObject({
        outcome: "termination_failed",
        error_code: "runtime_wake_worker_termination_failed",
        cleanup_error_code: "runtime_wake_worker_termination_failed",
      });
      const lock = store.getSessionLock("claude-code", "session_stuck");
      expect(lock).toMatchObject({state: "active", fencing_epoch: 1});
      workerPid = lock?.child_pid ?? null;
      expect(workerPid).not.toBeNull();
      expect(store.listNotifications(scope)[0]).toMatchObject({
        state: "claimed",
        claim_child_pid: workerPid,
        executed_at: expect.any(String),
      });
      if (workerPid === null) throw new Error("runtime wake worker pid was not recorded");
      if (process.platform === "win32") process.kill(workerPid, "SIGKILL");
      else process.kill(-workerPid, "SIGKILL");
      await waitForProcessExit(workerPid);
      workerPid = null;
      expect(store.claimPending(scope)).toBeNull();
      expect(store.listNotifications(scope)[0]).toMatchObject({
        state: "delivered",
        executed_at: expect.any(String),
      });
    } finally {
      if (workerPid !== null) {
        if (process.platform === "win32") process.kill(workerPid, "SIGKILL");
        else process.kill(-workerPid, "SIGKILL");
        await waitForProcessExit(workerPid);
      }
      store.close();
    }
  });

  it("never starts the model before the wrapper claim is attached", async () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const sentinel = join(workspace, "model-started.txt");
    const script = writeScript(workspace, "must-not-run.mjs", `
      const {writeFileSync} = await import("node:fs");
      writeFileSync(${JSON.stringify(sentinel)}, "started", "utf8");
      console.log(JSON.stringify({ok: true}));
    `);
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    try {
      seedTarget({store, workspace});
      const fencedStore: RuntimeWakeStore = {
        ...store,
        attachClaimProcess: () => {
          throw new CommonsError("claim changed before attach", {
            code: "runtime_wake_claim_lost",
          });
        },
      };
      expect(await deliverPendingRuntimeWake({
        store: fencedStore,
        scope,
        invocationFactory: fakeInvocation(script),
        retryAfterSeconds: 0,
        terminationGraceMs: 100,
      })).toMatchObject({outcome: "retry_scheduled", error_code: "runtime_wake_claim_lost"});
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("bounds runtime output and retries without persisting it", async () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const script = writeScript(workspace, "noisy.mjs", `
      process.stdout.write(JSON.stringify({value: "x".repeat(4096)}) + "\\n");
      setInterval(() => undefined, 1000);
    `);
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    try {
      seedTarget({store, workspace});
      const result = await deliverPendingRuntimeWake({
        store,
        scope,
        invocationFactory: fakeInvocation(script),
        maxOutputBytes: 256,
        retryAfterSeconds: 0,
        terminationGraceMs: 100,
      });
      expect(result).toMatchObject({
        outcome: "retry_scheduled",
        error_code: "runtime_wake_output_limit",
        worker: {
          reason: "output_limit",
          stdout_truncated: true,
          output_valid: false,
        },
      });
      expect(store.listNotifications(scope)[0]).toMatchObject({
        state: "pending",
        last_error_code: "runtime_wake_output_limit",
      });
    } finally {
      store.close();
    }
  });

  it("cancels a running process when its target is disabled", async () => {
    const home = temporaryDirectory();
    const workspace = temporaryDirectory();
    const started = join(workspace, "running.pid");
    const script = writeScript(workspace, "long-running.mjs", `
      const {writeFileSync} = await import("node:fs");
      writeFileSync(${JSON.stringify(started)}, String(process.pid), "utf8");
      setInterval(() => undefined, 1000);
    `);
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    try {
      const target = seedTarget({store, workspace});
      const delivery = deliverPendingRuntimeWake({
        store,
        scope,
        invocationFactory: fakeInvocation(script, {timeoutMs: 10_000}),
        maintenanceIntervalMs: 25,
        retryAfterSeconds: 0,
        terminationGraceMs: 100,
      });
      await waitForFile(started);
      store.upsertTarget({...target, enabled: false});
      expect(await delivery).toMatchObject({
        outcome: "cleared",
        error_code: "runtime_wake_claim_lost",
      });
      const pid = Number(readFileSync(started, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
      expect(store.listNotifications(scope)[0]).toMatchObject({
        state: "cleared",
        cancel_requested: false,
      });
    } finally {
      store.close();
    }
  });
});
