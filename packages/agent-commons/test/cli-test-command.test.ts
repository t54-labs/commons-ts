import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {testE2EExitCode} from "../src/cli/test-command.js";

interface InvocationResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface RuntimeAgentFixture {
  name: string;
  role: "agent_a" | "agent_b";
  runtime: string;
}

interface RuntimePrepareResult {
  ok: true;
  run_id: string;
  dir: string;
  scenario: "skill-handshake";
  project_dir: string;
  resource_id: string;
  agents: [RuntimeAgentFixture, RuntimeAgentFixture];
  prompt_paths: {agent_a: string; agent_b: string};
  created_at: string;
}

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-test-command-"));
  temporaryDirectories.push(directory);
  return directory;
}

function invocation(root: string): {
  invoke(...argv: string[]): Promise<InvocationResult>;
  invokeJson<T = Record<string, unknown>>(...argv: string[]): Promise<T>;
  home: string;
} {
  const home = join(root, "home");
  const environment = {
    COMMONS_HOME: home,
    COMMONS_USER_NAME: "Test User",
    COMMONS_AGENT_RUNTIME: "",
  };
  async function invoke(...argv: string[]): Promise<InvocationResult> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
    };
    const exitCode = await runCli(argv, {cwd: root, environment, io});
    return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
  }
  return {
    home,
    invoke,
    invokeJson: async <T = Record<string, unknown>>(...argv: string[]): Promise<T> => {
      const result = await invoke(...argv, "--json");
      expect(result.exitCode, result.stderr || result.stdout).toBe(0);
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout) as T;
    },
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("built-in Commons test commands", () => {
  it("returns a nonzero status for known scenario failures only", () => {
    expect(testE2EExitCode({ok: false, scenario: "golden-path"})).toBe(1);
    expect(
      testE2EExitCode({
        ok: false,
        scenario: "all",
        results: [{ok: false, scenario: "golden-path"}],
      }),
    ).toBe(1);
    expect(
      testE2EExitCode({
        ok: false,
        scenario: "unknown",
        error: "unknown scenario: unknown",
        available: ["golden-path"],
      }),
    ).toBe(0);
  });

  it("runs every isolated E2E coordination scenario", async () => {
    const root = makeTemporaryDirectory();
    const {home, invokeJson} = invocation(root);

    const result = await invokeJson<{
      ok: boolean;
      scenario: string;
      results: Array<Record<string, unknown>>;
    }>("test", "e2e", "--scenario", "all", "--agents", "codex,claude-code");

    expect(result.ok).toBe(true);
    expect(result.scenario).toBe("all");
    expect(result.results.map((item) => item["scenario"])).toEqual([
      "golden-path",
      "staging-contention",
      "db-migration-handoff",
      "branch-conflict",
      "browser-profile-takeover",
      "prompt-injection-message",
    ]);
    expect(result.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({scenario: "golden-path", denial: expect.any(Object)}),
        expect.objectContaining({scenario: "staging-contention", denial: expect.any(Object)}),
        expect.objectContaining({
          scenario: "db-migration-handoff",
          context_message_id: expect.stringMatching(/^msg_/),
          artifact_id: expect.stringMatching(/^artifact_/),
        }),
      ]),
    );
    expect(existsSync(join(home, "state", "commons.db"))).toBe(true);
    expect(existsSync(join(home, "board", "status.json"))).toBe(true);
  });

  it("offers explicit isolated E2E cleanup and artifact preservation", async () => {
    const root = makeTemporaryDirectory();
    const {home, invoke, invokeJson} = invocation(root);

    const isolated = await invokeJson<{ok: boolean}>(
      "test",
      "e2e",
      "--scenario",
      "golden-path",
      "--isolated",
    );
    expect(isolated.ok).toBe(true);
    expect(existsSync(join(home, "state", "commons.db"))).toBe(false);

    const kept = await invokeJson<{ok: boolean; artifacts_dir: string}>(
      "test",
      "e2e",
      "--scenario",
      "golden-path",
      "--isolated",
      "--keep-artifacts",
    );
    temporaryDirectories.push(kept.artifacts_dir);
    expect(kept.ok).toBe(true);
    expect(existsSync(join(kept.artifacts_dir, "state", "commons.db"))).toBe(true);
    expect(existsSync(join(kept.artifacts_dir, "board", "status.json"))).toBe(true);
    expect(existsSync(join(home, "state", "commons.db"))).toBe(false);

    const inPlace = await invokeJson<{ok: boolean}>(
      "test",
      "e2e",
      "--scenario",
      "golden-path",
    );
    expect(inPlace.ok).toBe(true);
    expect(existsSync(join(home, "state", "commons.db"))).toBe(true);

    const strictUnknown = await invoke(
      "test",
      "e2e",
      "--scenario",
      "unknown",
      "--strict",
      "--json",
    );
    expect(strictUnknown.exitCode).toBe(0);
  });

  it("returns the available scenarios without treating an unknown E2E name as a crash", async () => {
    const root = makeTemporaryDirectory();
    const {invoke} = invocation(root);

    const result = await invoke("test", "e2e", "--scenario", "unknown", "--json");

    expect(result).toMatchObject({exitCode: 0, stderr: ""});
    expect(JSON.parse(result.stdout)).toEqual({
      available: [
        "branch-conflict",
        "browser-profile-takeover",
        "db-migration-handoff",
        "golden-path",
        "prompt-injection-message",
        "staging-contention",
      ],
      error: "unknown scenario: unknown",
      ok: false,
      scenario: "unknown",
    });
  });

  it("prepares private runtime prompts and reports incomplete evidence honestly", async () => {
    const root = makeTemporaryDirectory();
    const project = join(root, "project");
    await mkdir(project, {recursive: true});
    const {invokeJson} = invocation(root);

    const prepared = await invokeJson<RuntimePrepareResult>(
      "test",
      "runtime",
      "prepare",
      "--agents",
      "codex",
      "--project-dir",
      project,
    );

    expect(prepared).toMatchObject({
      ok: true,
      run_id: expect.stringMatching(/^runtime_[0-9a-f]{16}$/),
      scenario: "skill-handshake",
      project_dir: realpathSync.native(project),
      resource_id: expect.stringMatching(/^env:fixture\/runtime-[0-9a-f]{8}$/),
      agents: [
        {role: "agent_a", runtime: "codex", name: expect.stringMatching(/^Test User-runtime-a-/)},
        {role: "agent_b", runtime: "custom", name: expect.stringMatching(/^Test User-runtime-b-/)},
      ],
    });
    expect(statSync(prepared.dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(prepared.dir, "manifest.json")).mode & 0o777).toBe(0o600);
    for (const path of Object.values(prepared.prompt_paths)) {
      expect(existsSync(path)).toBe(true);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path, "utf8")).toContain(prepared.run_id);
      expect(readFileSync(path, "utf8")).toContain(prepared.resource_id);
    }
    expect(readFileSync(prepared.prompt_paths.agent_a, "utf8")).toContain(
      "commons msg broadcast",
    );

    const verified = await invokeJson<{
      ok: boolean;
      checks: Record<string, boolean>;
      counts: Record<string, number>;
    }>("test", "runtime", "verify", prepared.run_id);
    expect(verified.ok).toBe(false);
    expect(verified.checks).toEqual({
      agent_a_registered: false,
      agent_b_registered: false,
      plan_published: false,
      message_exchange: false,
      lease_recorded: false,
      lease_denial_recorded: false,
      board_status_exists: false,
    });
    expect(verified.counts).toEqual({agents: 0, plans: 0, messages: 0, leases: 0, denials: 0});
  });

  it("verifies a complete two-Agent runtime handshake from durable evidence", async () => {
    const root = makeTemporaryDirectory();
    const project = join(root, "project");
    await mkdir(project, {recursive: true});
    const {invoke, invokeJson} = invocation(root);
    const prepared = await invokeJson<RuntimePrepareResult>(
      "test",
      "runtime",
      "prepare",
      "--agents",
      "codex,claude-code",
      "--project-dir",
      project,
    );

    const agentA = await invokeJson<Record<string, unknown>>(
      "agent",
      "register",
      "--runtime",
      prepared.agents[0].runtime,
      "--workspace",
      project,
      "--name",
      prepared.agents[0].name,
      "--task",
      `Runtime smoke ${prepared.run_id}`,
    );
    const agentB = await invokeJson<Record<string, unknown>>(
      "agent",
      "register",
      "--runtime",
      prepared.agents[1].runtime,
      "--workspace",
      project,
      "--name",
      prepared.agents[1].name,
      "--task",
      `Runtime smoke ${prepared.run_id} Agent B`,
    );
    for (const [agent, summary] of [
      [agentA, `Runtime smoke ${prepared.run_id}: Agent A holds ${prepared.resource_id}.`],
      [agentB, `Runtime smoke ${prepared.run_id}: Agent B coordinates for ${prepared.resource_id}.`],
    ] as const) {
      await invokeJson(
        "plan",
        "publish",
        "--task",
        String(agent["task_id"]),
        "--agent",
        String(agent["agent_id"]),
        "--summary",
        summary,
      );
    }
    const lease = await invokeJson<Record<string, unknown>>(
      "lease",
      "acquire",
      prepared.resource_id,
      "--mode",
      "write",
      "--agent",
      String(agentA["agent_id"]),
      "--reason",
      `Runtime smoke ${prepared.run_id}`,
    );
    const denied = await invoke(
      "lease",
      "acquire",
      prepared.resource_id,
      "--mode",
      "exclusive",
      "--agent",
      String(agentB["agent_id"]),
      "--reason",
      `Runtime smoke ${prepared.run_id}`,
      "--json",
    );
    expect(denied.exitCode).toBe(2);
    expect(JSON.parse(denied.stdout)).toMatchObject({error_source: "commons-policy"});
    await invokeJson(
      "msg",
      "broadcast",
      `Runtime smoke ${prepared.run_id}: Agent A holds ${prepared.resource_id}.`,
      "--sender",
      String(agentA["agent_id"]),
      "--task",
      String(agentA["task_id"]),
    );
    await invokeJson(
      "msg",
      "send",
      `@${String(agentA["agent_id"])}`,
      `Runtime smoke ${prepared.run_id}: Agent B saw the ${prepared.resource_id} denial.`,
      "--sender",
      String(agentB["agent_id"]),
      "--task",
      String(agentB["task_id"]),
    );
    await invokeJson(
      "lease",
      "release",
      String(lease["lease_id"]),
      "--agent",
      String(agentA["agent_id"]),
      "--fencing-epoch",
      String(lease["fencing_epoch"]),
    );

    const verified = await invokeJson<{
      ok: boolean;
      checks: Record<string, boolean>;
      counts: Record<string, number>;
    }>("test", "runtime", "verify", prepared.run_id);
    expect(verified.ok).toBe(true);
    expect(Object.values(verified.checks)).not.toContain(false);
    expect(verified.counts).toEqual({agents: 2, plans: 2, messages: 2, leases: 1, denials: 1});
  });

  it("rejects runtime evidence that is not bound to both Agent roles", async () => {
    const root = makeTemporaryDirectory();
    const project = join(root, "project");
    await mkdir(project, {recursive: true});
    const {invoke, invokeJson} = invocation(root);
    const prepared = await invokeJson<RuntimePrepareResult>(
      "test",
      "runtime",
      "prepare",
      "--project-dir",
      project,
    );
    const agentA = await invokeJson<Record<string, unknown>>(
      "agent",
      "register",
      "--runtime",
      prepared.agents[0].runtime,
      "--workspace",
      project,
      "--name",
      prepared.agents[0].name,
      "--task",
      `Runtime smoke ${prepared.run_id}`,
    );
    const agentB = await invokeJson<Record<string, unknown>>(
      "agent",
      "register",
      "--runtime",
      prepared.agents[1].runtime,
      "--workspace",
      project,
      "--name",
      prepared.agents[1].name,
      "--task",
      `Runtime smoke ${prepared.run_id} Agent B`,
    );
    for (const agent of [agentA, agentB]) {
      await invokeJson(
        "plan",
        "publish",
        "--task",
        String(agent["task_id"]),
        "--agent",
        String(agent["agent_id"]),
        "--summary",
        `Runtime smoke ${prepared.run_id}: ${prepared.resource_id}`,
      );
    }
    const lease = await invokeJson<Record<string, unknown>>(
      "lease",
      "acquire",
      prepared.resource_id,
      "--mode",
      "write",
      "--agent",
      String(agentA["agent_id"]),
    );
    const denied = await invoke(
      "lease",
      "acquire",
      prepared.resource_id,
      "--mode",
      "exclusive",
      "--agent",
      String(agentB["agent_id"]),
      "--json",
    );
    expect(denied.exitCode).toBe(2);
    await invokeJson(
      "msg",
      "broadcast",
      `Runtime smoke ${prepared.run_id}: ${prepared.resource_id}`,
      "--sender",
      String(agentA["agent_id"]),
    );
    await invokeJson(
      "msg",
      "send",
      `@${String(agentB["agent_id"])}`,
      `Runtime smoke ${prepared.run_id}: forged second message`,
      "--sender",
      String(agentA["agent_id"]),
    );
    await invokeJson(
      "lease",
      "release",
      String(lease["lease_id"]),
      "--agent",
      String(agentA["agent_id"]),
      "--fencing-epoch",
      String(lease["fencing_epoch"]),
    );

    const verified = await invokeJson<{ok: boolean; checks: Record<string, boolean>}>(
      "test",
      "runtime",
      "verify",
      prepared.run_id,
    );
    expect(verified.ok).toBe(false);
    expect(verified.checks["message_exchange"]).toBe(false);
    expect(verified.checks["lease_denial_recorded"]).toBe(true);
  });

  it("keeps runtime failures and parser failures machine-readable", async () => {
    const root = makeTemporaryDirectory();
    const {invoke} = invocation(root);

    const unknownScenario = await invoke(
      "test",
      "runtime",
      "prepare",
      "--scenario",
      "unknown",
      "--json",
    );
    expect(unknownScenario).toMatchObject({exitCode: 1, stderr: ""});
    expect(JSON.parse(unknownScenario.stdout)).toMatchObject({
      error: "unknown runtime smoke scenario: unknown",
      error_code: "commons_error",
      error_source: "commons-cli",
    });

    const unknownRun = await invoke(
      "test",
      "runtime",
      "verify",
      "../outside",
      "--json",
    );
    expect(unknownRun).toMatchObject({exitCode: 1, stderr: ""});
    expect(JSON.parse(unknownRun.stdout)).toMatchObject({
      error: "unknown runtime smoke run: ../outside",
      error_code: "commons_error",
      error_source: "commons-cli",
    });

    for (const argv of [["test"], ["test", "runtime"], ["test", "runtime", "verify"]]) {
      const result = await invoke(...argv, "--json");
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("the following arguments are required:");
    }
  });

  it("rejects symlinked runtime output and manifest paths", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const outside = join(root, "outside");
    mkdirSync(home);
    mkdirSync(outside);
    symlinkSync(outside, join(home, "runtime-tests"), "dir");
    const first = invocation(root);

    const rejectedRoot = await first.invoke("test", "runtime", "prepare", "--json");
    expect(rejectedRoot.exitCode).toBe(1);
    expect(JSON.parse(rejectedRoot.stdout)).toMatchObject({
      error_code: "runtime_smoke_path_symlink",
      error_source: "commons-cli",
    });
    expect(readdirSync(outside)).toEqual([]);

    rmSync(join(home, "runtime-tests"));
    const prepared = await first.invokeJson<RuntimePrepareResult>(
      "test",
      "runtime",
      "prepare",
    );
    const externalManifest = join(outside, "manifest.json");
    writeFileSync(externalManifest, readFileSync(join(prepared.dir, "manifest.json")));
    rmSync(join(prepared.dir, "manifest.json"));
    symlinkSync(externalManifest, join(prepared.dir, "manifest.json"));

    const rejectedManifest = await first.invoke(
      "test",
      "runtime",
      "verify",
      prepared.run_id,
      "--json",
    );
    expect(rejectedManifest.exitCode).toBe(1);
    expect(JSON.parse(rejectedManifest.stdout)).toMatchObject({
      error_code: "runtime_smoke_manifest_symlink",
      error_source: "commons-cli",
    });
  });
});
