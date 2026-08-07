import {existsSync, mkdtempSync, rmSync} from "node:fs";
import {mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cli = join(packageRoot, "dist", "cli", "commons.js");
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-agent-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function invokeWithEnvironment(
  home: string,
  environment: Record<string, string>,
  ...argv: string[]
): {status: number | null; stdout: string; stderr: string} {
  const result = spawnSync(process.execPath, [cli, ...argv], {
    encoding: "utf8",
    env: {...process.env, COMMONS_HOME: home, ...environment},
  });
  return {status: result.status, stdout: result.stdout, stderr: result.stderr};
}

function invoke(home: string, ...argv: string[]): {status: number | null; stdout: string; stderr: string} {
  return invokeWithEnvironment(home, {COMMONS_AGENT_RUNTIME: ""}, ...argv);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("compiled local Agent CLI", () => {
  it("runs the complete registration and presence lifecycle", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const workspace = join(root, "fixture-project");
    await mkdir(workspace, {recursive: true});

    expect(invoke(home, "user", "set", "--name", "Sergio", "--json").status).toBe(0);
    const registration = invoke(
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--workspace",
      workspace,
      "--name",
      "api",
      "--task",
      "Build API",
      "--json",
    );
    expect(registration.status).toBe(0);
    expect(registration.stderr).toBe("");
    const registered = JSON.parse(registration.stdout) as Record<string, unknown>;
    expect(registered).toMatchObject({
      name: "Sergio-api",
      runtime: "codex",
      user_name: "Sergio",
      user_slug: "sergio",
    });
    expect(registered["agent_id"]).toMatch(/^agent_[0-9a-f]{16}$/);
    expect(registered["task_id"]).toMatch(/^task_[0-9a-f]{16}$/);

    const agentId = String(registered["agent_id"]);
    const listed = invoke(home, "agent", "list", "--json");
    expect(listed.status).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([
      expect.objectContaining({agent_id: agentId, name: "Sergio-api", status: "online"}),
    ]);

    const heartbeat = invoke(
      home,
      "agent",
      "heartbeat",
      "--agent",
      agentId,
      "--status",
      "busy",
      "--json",
    );
    expect(heartbeat.status).toBe(0);
    expect(JSON.parse(heartbeat.stdout)).toMatchObject({ok: true, agent_id: agentId});
    expect(JSON.parse(invoke(home, "agent", "show", agentId, "--json").stdout)).toMatchObject({
      status: "busy",
    });

    const unregistered = invoke(home, "agent", "unregister", agentId, "--json");
    expect(unregistered.status).toBe(0);
    expect(JSON.parse(unregistered.stdout)).toEqual({ok: true, agent_id: agentId, status: "offline"});
    expect(existsSync(join(home, "board", "agents", `${agentId}.json`))).toBe(true);
    expect(existsSync(join(home, "board", "status.json"))).toBe(true);
    expect(existsSync(join(home, "board", "audit", "events.jsonl"))).toBe(true);
  }, 30_000);

  it("requires a configured human name before registration", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "fixture-project");
    await mkdir(workspace, {recursive: true});

    const result = invoke(
      join(root, "home"),
      "agent",
      "register",
      "--runtime",
      "codex",
      "--workspace",
      workspace,
      "--json",
    );

    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error_code: "user_name_required",
      error_source: "commons-cli",
    });
    expect(existsSync(join(root, "home", "state", "commons.db"))).toBe(false);
  });

  it("resolves automatic runtime identity from an explicit adapter hint", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const workspace = join(root, "fixture-project");
    await mkdir(workspace, {recursive: true});
    expect(invoke(home, "user", "set", "--name", "Sergio", "--json").status).toBe(0);

    const hinted = invokeWithEnvironment(
      home,
      {COMMONS_AGENT_RUNTIME: "claude"},
      "agent",
      "register",
      "--runtime",
      "auto",
      "--workspace",
      workspace,
      "--name",
      "hinted",
      "--json",
    );
    const fallback = invoke(
      home,
      "agent",
      "register",
      "--runtime",
      "auto",
      "--workspace",
      workspace,
      "--name",
      "fallback",
      "--json",
    );
    const explicit = invokeWithEnvironment(
      home,
      {COMMONS_AGENT_RUNTIME: "codex"},
      "agent",
      "register",
      "--runtime",
      "cline",
      "--workspace",
      workspace,
      "--name",
      "explicit",
      "--json",
    );

    expect(JSON.parse(hinted.stdout)).toMatchObject({runtime: "claude-code"});
    expect(JSON.parse(fallback.stdout)).toMatchObject({runtime: "custom"});
    expect(JSON.parse(explicit.stdout)).toMatchObject({runtime: "cline"});
    expect(invoke(home, "agent", "list", "--json").stdout).not.toContain('"auto"');
  });
});
