import {spawn, spawnSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

interface Invocation {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const commonsCli = join(packageRoot, "dist", "cli", "commons.js");
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-guarded-process-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function invoke(home: string, ...argv: string[]): Invocation {
  return invokeFrom(home, home, ...argv);
}

function invokeFrom(home: string, cwd: string, ...argv: string[]): Invocation {
  const result = spawnSync(process.execPath, [commonsCli, ...argv], {
    cwd,
    encoding: "utf8",
    env: {...process.env, COMMONS_HOME: home},
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  return {exitCode: result.status, stderr: result.stderr, stdout: result.stdout};
}

function git(cwd: string, ...argv: string[]): string {
  const result = spawnSync("git", argv, {cwd, encoding: "utf8"});
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for file: ${path}`);
}

async function waitForFileContent(
  path: string,
  expected: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, "utf8").includes(expected)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for ${expected} in file: ${path}`);
}

function observedChildExit(child: ReturnType<typeof spawn>): ChildExit | null {
  if (child.exitCode === null && child.signalCode === null) return null;
  return {code: child.exitCode, signal: child.signalCode};
}

function childStreamsClosed(child: ReturnType<typeof spawn>): boolean {
  return (child.stdout === null || child.stdout.readableEnded)
    && (child.stderr === null || child.stderr.readableEnded);
}

async function waitForChildClose(
  child: ReturnType<typeof spawn>,
  timeoutMs = 10_000,
): Promise<ChildExit> {
  const observed = observedChildExit(child);
  if (observed !== null && childStreamsClosed(child)) return observed;

  return new Promise<ChildExit>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for child ${String(child.pid)} to close`));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      child.off("error", onError);
      child.off("close", onClose);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      resolvePromise({code, signal});
    };
    child.once("error", onError);
    child.once("close", onClose);

    const racedExit = observedChildExit(child);
    if (racedExit !== null && childStreamsClosed(child)) {
      cleanup();
      resolvePromise(racedExit);
    }
  });
}

async function forceStopChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (observedChildExit(child) === null) child.kill("SIGKILL");
  await waitForChildClose(child, 5_000);
}

async function waitForActiveLease(home: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const leases = invokeJson<Array<Record<string, unknown>>>(home, "lease", "list", "--active");
    if (leases[0]) return leases[0];
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error("timed out waiting for an active lease");
}

function invokeJson<T = Record<string, unknown>>(home: string, ...argv: string[]): T {
  const result = invoke(home, ...argv, "--json");
  if (result.exitCode !== 0) {
    throw new Error(`CLI failed (${String(result.exitCode)}): ${result.stdout}\n${result.stderr}`);
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as T;
}

function enrollLocalWorkspace(home: string, workspace: string): void {
  const result = invokeFrom(
    home,
    workspace,
    "scope",
    "enroll",
    "--workspace",
    workspace,
    "--mode",
    "local",
    "--json",
  );
  if (result.exitCode !== 0) {
    throw new Error(`scope enrollment failed: ${result.stdout}\n${result.stderr}`);
  }
}

function makeLocalWorkspace(): string {
  const home = makeTemporaryDirectory();
  enrollLocalWorkspace(home, home);
  return home;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("guarded command process contract", () => {
  it("preserves argv, records failure, releases the lease, and propagates the child exit", () => {
    const home = makeLocalWorkspace();
    invokeJson(home, "user", "set", "--name", "Sergio");
    const agent = invokeJson<{agent_id: string}>(
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "guarded-runner",
    );
    const childScript = [
      "process.stdout.write(JSON.stringify(process.argv.slice(1)));",
      "process.stderr.write('child-stderr');",
      "process.exit(7);",
    ].join("");

    const result = invoke(
      home,
      "run",
      "--resource",
      "server:fixture/process",
      "--mode",
      "exclusive",
      "--ttl",
      "5m",
      "--reason",
      "process contract",
      "--agent",
      agent.agent_id,
      "--json",
      "--",
      process.execPath,
      "-e",
      childScript,
      "space value",
      ";touch-not-executed",
      "--json",
      "token=this-is-not-real",
      "--token",
      "separate-not-real-secret",
      "https://fixture-user:url-not-real-secret@example.invalid/path",
    );

    expect(result.exitCode).toBe(7);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      exit_code: 7,
      stdout:
        '["space value",";touch-not-executed","--json","token=this-is-not-real","--token","separate-not-real-secret","https://fixture-user:url-not-real-secret@example.invalid/path"]',
      stderr: "child-stderr",
      lease: {
        resource_id: "server:fixture/process",
        mode: "exclusive",
        holder_agent_id: agent.agent_id,
      },
    });
    expect(invokeJson(home, "lease", "list", "--active")).toEqual([]);
    const events = invokeJson<Array<{event_type: string; payload: string}>>(
      home,
      "audit",
      "resource",
      "server:fixture/process",
    );
    expect(events.map((event) => event.event_type)).toEqual([
      "lease.released",
      "operation.failed",
      "operation.started",
      "lease.granted",
    ]);
    const startedPayload = events.find((event) => event.event_type === "operation.started")?.payload ?? "";
    expect(startedPayload).toContain("token=[REDACTED]");
    expect(startedPayload).not.toContain("token=this-is-not-real");
    expect(startedPayload).not.toContain("separate-not-real-secret");
    expect(startedPayload).toContain("--token '[REDACTED]'");
    expect(startedPayload).not.toContain("url-not-real-secret");
    expect(startedPayload).toContain("https://fixture-user:[REDACTED]@example.invalid/path");
  });

  it("records exit 127 and releases the lease when the child cannot launch", () => {
    const home = makeLocalWorkspace();
    const failed = invoke(
      home,
      "run",
      "--resource",
      "server:fixture/missing-command",
      "--json",
      "--",
      "definitely-not-a-real-command",
    );

    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toBe("");
    expect(JSON.parse(failed.stdout)).toMatchObject({
      error: expect.stringContaining("unable to start wrapped command"),
      error_code: "commons_error",
      error_source: "commons-cli",
    });
    expect(invokeJson(home, "lease", "list", "--active")).toEqual([]);
    const events = invokeJson<Array<{event_type: string; payload: string}>>(
      home,
      "audit",
      "resource",
      "server:fixture/missing-command",
    );
    expect(events.map((event) => event.event_type)).toEqual([
      "lease.released",
      "operation.failed",
      "operation.started",
      "lease.granted",
    ]);
    expect(JSON.parse(events[1]?.payload ?? "{}")).toMatchObject({
      exit_code: 127,
      error_type: "ENOENT",
    });
  });

  it.each([
    {mode: "unknown", errorCode: "scope_unknown"},
    {mode: "disabled", errorCode: "scope_disabled"},
  ])("refuses $mode scope instead of silently using local coordination", ({mode, errorCode}) => {
    const home = makeTemporaryDirectory();
    if (mode !== "unknown") {
      invokeJson(
        home,
        "scope",
        "enroll",
        "--workspace",
        home,
        "--mode",
        mode,
      );
    }
    const marker = join(home, "must-not-run");

    const result = invoke(
      home,
      "run",
      "--resource",
      "server:fixture/scope",
      "--json",
      "--",
      process.execPath,
      "-e",
      "require('node:fs').writeFileSync(process.argv[1], 'ran')",
      marker,
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({error_code: errorCode});
    expect(existsSync(marker)).toBe(false);
  });

  it("requires explicit Agent attribution before any Relay request or child launch", () => {
    const home = makeTemporaryDirectory();
    invokeJson(
      home,
      "remote",
      "add",
      "fixture",
      "--url",
      "http://127.0.0.1:1",
      "--token-env",
      "GUARDED_TEST_TOKEN",
      "--project",
      "fixture",
    );
    invokeJson(
      home,
      "scope",
      "enroll",
      "--workspace",
      home,
      "--mode",
      "remote",
      "--remote",
      "fixture",
      "--project",
      "fixture",
    );
    const marker = join(home, "remote-must-not-run");

    const result = invoke(
      home,
      "run",
      "--resource",
      "server:fixture/remote",
      "--json",
      "--",
      process.execPath,
      "-e",
      "require('node:fs').writeFileSync(process.argv[1], 'ran')",
      marker,
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error_code: "remote_guarded_agent_required",
    });
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "escalates a repeated termination signal to the entire child process group",
    async () => {
      const home = makeLocalWorkspace();
      const marker = join(home, "repeated-signal-marker");
      const childScript = [
        "const fs=require('node:fs');",
        "const marker=process.argv[1];",
        "process.on('SIGTERM',()=>fs.appendFileSync(marker,':sigterm'));",
        "fs.writeFileSync(marker,`${process.pid}:ready`);",
        "setInterval(()=>{},1000);",
      ].join("");
      const wrapper = spawn(
        process.execPath,
        [
          commonsCli,
          "run",
          "--resource",
          "server:fixture/repeated-signal",
          "--json",
          "--",
          process.execPath,
          "-e",
          childScript,
          marker,
        ],
        {
          cwd: home,
          env: {...process.env, COMMONS_HOME: home},
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const stdout: string[] = [];
      const stderr: string[] = [];
      wrapper.stdout.setEncoding("utf8");
      wrapper.stderr.setEncoding("utf8");
      wrapper.stdout.on("data", (chunk: string) => stdout.push(chunk));
      wrapper.stderr.on("data", (chunk: string) => stderr.push(chunk));
      try {
        await waitForFile(marker);
        wrapper.kill("SIGTERM");
        await waitForFileContent(marker, ":sigterm");
        wrapper.kill("SIGTERM");
        const exit = await waitForChildClose(wrapper);

        expect(exit).toEqual({code: 137, signal: null});
        expect(stderr.join("")).toBe("");
        expect(JSON.parse(stdout.join(""))).toMatchObject({exit_code: 137});
        const childPid = Number.parseInt(readFileSync(marker, "utf8"), 10);
        expect(() => process.kill(childPid, 0)).toThrow();
        expect(invokeJson(home, "lease", "list", "--active")).toEqual([]);
      } finally {
        await forceStopChild(wrapper);
      }
    },
  );

  it("denies a conflicting operation before the child can create side effects", () => {
    const home = makeLocalWorkspace();
    invokeJson(home, "user", "set", "--name", "Sergio");
    const holder = invokeJson<{agent_id: string}>(
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "holder",
    );
    const contender = invokeJson<{agent_id: string}>(
      home,
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "contender",
    );
    invokeJson(
      home,
      "lease",
      "acquire",
      "deploy-slot:fixture/staging",
      "--mode",
      "exclusive",
      "--agent",
      holder.agent_id,
    );
    const marker = join(home, "must-not-exist");

    const denied = invoke(
      home,
      "run",
      "--resource",
      "deploy-slot:fixture/staging",
      "--mode",
      "write",
      "--agent",
      contender.agent_id,
      "--json",
      "--",
      process.execPath,
      "-e",
      "require('node:fs').writeFileSync(process.argv[1], 'ran')",
      marker,
    );

    expect(denied.exitCode).toBe(2);
    expect(JSON.parse(denied.stdout)).toMatchObject({
      error_code: "policy_denied",
      error_source: "commons-policy",
    });
    expect(existsSync(marker)).toBe(false);
    expect(invokeJson<Array<Record<string, unknown>>>(home, "lease", "list", "--active"))
      .toEqual([expect.objectContaining({holder_agent_id: holder.agent_id})]);
    expect(
      invokeJson<Array<{event_type: string}>>(
        home,
        "audit",
        "resource",
        "deploy-slot:fixture/staging",
      ).map((event) => event.event_type),
    ).not.toContain("operation.started");
  });

  it("runs staging deploys with exclusive ownership and safe defaults", () => {
    const home = makeLocalWorkspace();
    const result = invoke(
      home,
      "deploy",
      "staging",
      "--resource",
      "deploy-slot:fixture/staging",
      "--json",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write(JSON.stringify({lease:process.env.COMMONS_LEASE_ID,resource:process.env.COMMONS_RESOURCE_ID,mode:process.env.COMMONS_LEASE_MODE,epoch:process.env.COMMONS_FENCING_EPOCH}))",
    );

    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      exit_code: number;
      stdout: string;
      lease: {lease_id: string; fencing_epoch: number; resource_id: string; mode: string};
    };
    expect(payload).toMatchObject({
      exit_code: 0,
      stderr: "",
      lease: {
        resource_id: "deploy-slot:fixture/staging",
        mode: "exclusive",
      },
    });
    expect(JSON.parse(payload.stdout)).toEqual({
      lease: payload.lease.lease_id,
      resource: "deploy-slot:fixture/staging",
      mode: "exclusive",
      epoch: String(payload.lease.fencing_epoch),
    });
    expect(invokeJson<Array<Record<string, unknown>>>(home, "lease", "list")).toEqual([
      expect.objectContaining({
        resource_id: "deploy-slot:fixture/staging",
        mode: "exclusive",
        reason: "staging deploy",
        state: "released",
      }),
    ]);
  });

  it.each([
    {
      label: "database migrations",
      argv: ["db", "migrate"],
      resource: "db:fixture/staging",
      mode: "maintenance",
      reason: "database migration",
    },
    {
      label: "git pushes",
      argv: ["git", "push"],
      resource: "git-branch:fixture/main",
      mode: "write",
      reason: "git push",
    },
    {
      label: "server restarts",
      argv: ["server", "restart"],
      resource: "server:fixture/api",
      mode: "exclusive",
      reason: "server restart",
    },
  ])("runs $label with its canonical policy defaults", ({argv, resource, mode, reason}) => {
    const home = makeLocalWorkspace();
    const result = invoke(
      home,
      ...argv,
      "--resource",
      resource,
      "--json",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write(process.argv[1])",
      resource,
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      exit_code: 0,
      stdout: resource,
      lease: {resource_id: resource, mode},
    });
    expect(invokeJson<Array<Record<string, unknown>>>(home, "lease", "list")).toEqual([
      expect.objectContaining({resource_id: resource, mode, reason, state: "released"}),
    ]);
  });

  it.each([
    {argv: ["run"], error: "missing command after --"},
    {argv: ["deploy", "staging"], error: "missing deploy command after --"},
    {argv: ["db", "migrate"], error: "missing migration command after --"},
    {argv: ["server", "restart"], error: "missing restart command after --"},
  ])("rejects a missing child for $argv without creating local state", ({argv, error}) => {
    const home = makeLocalWorkspace();
    const result = invoke(
      home,
      ...argv,
      "--resource",
      "server:fixture/missing-child",
      "--json",
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({error});
    expect(existsSync(join(home, "state", "commons.db"))).toBe(false);
  });

  it("claims a browser profile without inventing a wrapped operation", () => {
    const home = makeLocalWorkspace();
    invokeJson(home, "user", "set", "--name", "Sergio");
    const agent = invokeJson<{agent_id: string}>(
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "browser-user",
    );
    const lease = invokeJson<{
      lease_id: string;
      resource_id: string;
      mode: string;
      holder_agent_id: string;
      fencing_epoch: number;
    }>(
      home,
      "browser",
      "claim",
      "fixture/default",
      "--mode",
      "exclusive",
      "--ttl",
      "1m",
      "--agent",
      agent.agent_id,
    );

    expect(lease).toMatchObject({
      resource_id: "browser-profile:fixture/default",
      mode: "exclusive",
      holder_agent_id: agent.agent_id,
    });
    expect(
      invokeJson<Array<{event_type: string}>>(
        home,
        "audit",
        "resource",
        "browser-profile:fixture/default",
      ).map((event) => event.event_type),
    ).toEqual(["lease.granted"]);
    expect(
      invokeJson(
        home,
        "lease",
        "release",
        lease.lease_id,
        "--agent",
        agent.agent_id,
        "--fencing-epoch",
        String(lease.fencing_epoch),
      ),
    ).toEqual({ok: true, lease_id: lease.lease_id});
  });

  it("runs the default git push in the invoking working directory", () => {
    const home = makeLocalWorkspace();
    const remote = join(home, "remote.git");
    const worktree = join(home, "worktree");
    mkdirSync(worktree);
    git(home, "init", "--bare", remote);
    git(worktree, "init", "-b", "main");
    git(worktree, "config", "user.name", "Commons Test");
    git(worktree, "config", "user.email", "commons@example.invalid");
    writeFileSync(join(worktree, "proof.txt"), "guarded push\n", "utf8");
    git(worktree, "add", "proof.txt");
    git(worktree, "commit", "-m", "Add proof");
    git(worktree, "remote", "add", "origin", remote);
    git(worktree, "push", "-u", "origin", "main");
    writeFileSync(join(worktree, "proof.txt"), "guarded push updated\n", "utf8");
    git(worktree, "add", "proof.txt");
    git(worktree, "commit", "-m", "Update proof");
    enrollLocalWorkspace(home, worktree);

    const result = invokeFrom(
      home,
      worktree,
      "git",
      "push",
      "--resource",
      "git-branch:fixture/main",
      "--json",
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      exit_code: 0,
      lease: {mode: "write"},
    });
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(git(worktree, "rev-parse", "HEAD"));
  });

  it.each([
    {signal: "SIGINT" as const, suffix: "sigint", exitCode: 22},
    {signal: "SIGTERM" as const, suffix: "sigterm", exitCode: 23},
  ])("forwards $signal to the child and releases coordination state", async ({signal, suffix, exitCode}) => {
    const home = makeLocalWorkspace();
    const marker = join(home, "signal-marker");
    const childScript = [
      "const fs=require('node:fs');",
      "const marker=process.argv[1];",
      "fs.writeFileSync(marker,'ready');",
      "process.on('SIGINT',()=>{fs.appendFileSync(marker,':sigint');process.exit(22)});",
      "process.on('SIGTERM',()=>{fs.appendFileSync(marker,':sigterm');process.exit(23)});",
      "setInterval(()=>{},1000);",
    ].join("");
    const wrapper = spawn(
      process.execPath,
      [
        commonsCli,
        "run",
        "--resource",
        "server:fixture/signal",
        "--json",
        "--",
        process.execPath,
        "-e",
        childScript,
        marker,
      ],
      {
        cwd: home,
        env: {...process.env, COMMONS_HOME: home},
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    wrapper.stdout.setEncoding("utf8");
    wrapper.stderr.setEncoding("utf8");
    wrapper.stdout.on("data", (chunk: string) => stdout.push(chunk));
    wrapper.stderr.on("data", (chunk: string) => stderr.push(chunk));
    try {
      await waitForFile(marker);
      wrapper.kill(signal);
      const exit = await waitForChildClose(wrapper);
      expect(exit).toEqual({code: exitCode, signal: null});
      expect(stderr.join("")).toBe("");
      expect(JSON.parse(stdout.join(""))).toMatchObject({exit_code: exitCode});
      expect(readFileSync(marker, "utf8")).toBe(`ready:${suffix}`);
      expect(invokeJson(home, "lease", "list", "--active")).toEqual([]);
    } finally {
      await forceStopChild(wrapper);
    }
  });

  it("renews the same fenced lease while a guarded child outlives its TTL", () => {
    const home = makeLocalWorkspace();
    const result = invoke(
      home,
      "run",
      "--resource",
      "server:fixture/long-running",
      "--mode",
      "exclusive",
      "--ttl",
      "1s",
      "--json",
      "--",
      process.execPath,
      "-e",
      "setTimeout(()=>process.stdout.write('finished'),1600)",
    );

    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      exit_code: number;
      lease: {lease_id: string; fencing_epoch: number};
    };
    expect(payload).toMatchObject({exit_code: 0});
    const events = invokeJson<Array<{event_type: string; payload: string}>>(
      home,
      "audit",
      "resource",
      "server:fixture/long-running",
    );
    const renewals = events.filter((event) => event.event_type === "lease.renewed");
    expect(renewals.length).toBeGreaterThanOrEqual(1);
    for (const renewal of renewals) {
      expect(JSON.parse(renewal.payload)).toMatchObject({
        lease_id: payload.lease.lease_id,
        fencing_epoch: payload.lease.fencing_epoch,
      });
    }
  });

  it("does not report success when revocation races a fast child exit", async () => {
    const home = makeLocalWorkspace();
    const readyMarker = join(home, "fast-revocation-ready");
    const exitMarker = join(home, "fast-revocation-exit");
    const childScript = [
      "const fs=require('node:fs');",
      "const ready=process.argv[1];",
      "const exit=process.argv[2];",
      "fs.writeFileSync(ready,'ready');",
      "const timer=setInterval(()=>{",
      "if(fs.existsSync(exit)){clearInterval(timer);process.exit(0)}",
      "},5);",
    ].join("");
    const wrapper = spawn(
      process.execPath,
      [
        commonsCli,
        "run",
        "--resource",
        "server:fixture/fast-revocation",
        "--ttl",
        "30m",
        "--json",
        "--",
        process.execPath,
        "-e",
        childScript,
        readyMarker,
        exitMarker,
      ],
      {
        cwd: home,
        env: {...process.env, COMMONS_HOME: home},
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    wrapper.stdout.setEncoding("utf8");
    wrapper.stderr.setEncoding("utf8");
    wrapper.stdout.on("data", (chunk: string) => stdout.push(chunk));
    wrapper.stderr.on("data", (chunk: string) => stderr.push(chunk));
    try {
      await waitForFile(readyMarker);
      const lease = await waitForActiveLease(home);
      invokeJson(
        home,
        "lease",
        "force-release",
        String(lease["lease_id"]),
        "--reason",
        "race a fast child exit",
      );
      writeFileSync(exitMarker, "exit", "utf8");
      const exit = await waitForChildClose(wrapper);

      expect(exit).toEqual({code: 1, signal: null});
      expect(stderr.join("")).toBe("");
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        error_code: "guarded_lease_renewal_failed",
      });
      const events = invokeJson<Array<{event_type: string}>>(
        home,
        "audit",
        "resource",
        "server:fixture/fast-revocation",
      );
      expect(events.map((event) => event.event_type)).toContain("operation.failed");
      expect(events.map((event) => event.event_type)).not.toContain("operation.completed");
      expect(events.map((event) => event.event_type)).not.toContain("lease.released");
    } finally {
      await forceStopChild(wrapper);
    }
  }, 30_000);

  it("detects revocation promptly and kills a child that ignores graceful termination", async () => {
    const home = makeLocalWorkspace();
    const marker = join(home, "renewal-failure-marker");
    const childScript = [
      "const fs=require('node:fs');",
      "const marker=process.argv[1];",
      "process.on('SIGTERM',()=>fs.appendFileSync(marker,':sigterm'));",
      "fs.writeFileSync(marker,'ready');",
      "setTimeout(()=>process.exit(0),30000);",
    ].join("");
    const wrapper = spawn(
      process.execPath,
      [
        commonsCli,
        "run",
        "--resource",
        "server:fixture/renewal-failure",
        "--mode",
        "exclusive",
        "--ttl",
        "30m",
        "--json",
        "--",
        process.execPath,
        "-e",
        childScript,
        marker,
      ],
      {
        cwd: home,
        env: {...process.env, COMMONS_HOME: home},
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    wrapper.stdout.setEncoding("utf8");
    wrapper.stderr.setEncoding("utf8");
    wrapper.stdout.on("data", (chunk: string) => stdout.push(chunk));
    wrapper.stderr.on("data", (chunk: string) => stderr.push(chunk));
    try {
      await waitForFile(marker);
      const lease = await waitForActiveLease(home);
      invokeJson(
        home,
        "lease",
        "force-release",
        String(lease["lease_id"]),
        "--reason",
        "test renewal failure",
      );
      const revokedAt = Date.now();
      await waitForFileContent(marker, ":sigterm");
      expect(Date.now() - revokedAt).toBeLessThan(2_500);
      const exit = await waitForChildClose(wrapper);

      expect(exit).toEqual({code: 1, signal: null});
      expect(stderr.join("")).toBe("");
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        error_code: "guarded_lease_renewal_failed",
        error_source: "commons-cli",
      });
      expect(readFileSync(marker, "utf8")).toBe("ready:sigterm");
      expect(invokeJson(home, "lease", "list", "--active")).toEqual([]);
      const events = invokeJson<Array<{event_type: string}>>(
        home,
        "audit",
        "resource",
        "server:fixture/renewal-failure",
      );
      expect(events.map((event) => event.event_type)).not.toContain("lease.released");
      expect(events.map((event) => event.event_type)).toContain("operation.failed");
    } finally {
      await forceStopChild(wrapper);
    }
  }, 30_000);
});
