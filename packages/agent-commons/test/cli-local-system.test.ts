import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";

const temporaryDirectories: string[] = [];
const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const packageVersion = String(
  (JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {version: unknown})
    .version,
);
const defaultConfig =
  '[daemon]\nhost = "127.0.0.1"\nport = 8765\n\n[policy]\ndefault_lease_ttl = "30m"\nstale_agent_after = "90s"\n';

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-local-system-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local bootstrap, status, watch, and Board CLI", () => {
  it("initializes private state idempotently without replacing existing config", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const environment = {COMMONS_HOME: home};

    async function invoke(...argv: string[]): Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      };
      const exitCode = await runCli(argv, {environment, cwd: root, io});
      return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
    }

    const invalidBeforeInit = await invoke("watch", "--once", "--interval", "later", "--json");
    expect(invalidBeforeInit.exitCode).toBe(2);
    expect(existsSync(join(home, "state", "commons.db"))).toBe(false);

    const initialized = await invoke("init", "--json");
    expect(initialized).toMatchObject({exitCode: 0, stderr: ""});
    expect(JSON.parse(initialized.stdout)).toEqual({ok: true, config: join(home, "config.toml")});
    expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(defaultConfig);
    expect(statSync(join(home, "config.toml")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(home, "state", "commons.db"))).toBe(true);
    expect(existsSync(join(home, "board"))).toBe(false);

    const custom = `${defaultConfig}\n[custom]\nkeep = true\n`;
    writeFileSync(join(home, "config.toml"), custom, "utf8");
    const repeated = await invoke("init", "--json");
    expect(repeated.exitCode).toBe(0);
    expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(custom);
  });

  it("reports status, repairs watch state once, and synchronizes the Board", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const environment = {COMMONS_HOME: home};

    async function invoke(...argv: string[]): Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      };
      const exitCode = await runCli(argv, {environment, cwd: root, io});
      return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
    }

    async function invokeJson<T = Record<string, unknown>>(...argv: string[]): Promise<T> {
      const result = await invoke(...argv, "--json");
      expect(result.exitCode, result.stderr || result.stdout).toBe(0);
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout) as T;
    }

    const board = await invokeJson<{board: string}>("board", "path");
    expect(board).toEqual({board: join(home, "board")});
    expect(existsSync(join(home, "state", "commons.db"))).toBe(false);
    await invokeJson("user", "set", "--name", "Sergio");
    const agent = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "system",
      "--task",
      "Observe local status",
    );
    const status = await invokeJson<{
      version: string;
      agents: Array<{agent_id: string}>;
      tasks: Array<{task_id: string}>;
      active_leases: unknown[];
      unread_messages: unknown[];
      recent_events: unknown[];
    }>("status");
    expect(status).toMatchObject({
      version: packageVersion,
      agents: [expect.objectContaining({agent_id: agent["agent_id"]})],
      tasks: [expect.objectContaining({task_id: agent["task_id"]})],
      active_leases: [],
    });

    rmSync(join(home, "board", "status.json"));
    const watched = await invokeJson<typeof status>("watch", "--once");
    expect(watched).toEqual(status);
    expect(existsSync(join(home, "board", "status.json"))).toBe(true);
    expect(await invokeJson<typeof status>("watch", "--once", "--interval", "-1")).toEqual(
      status,
    );
    const invalidInterval = await invoke("status", "--interval", "later", "--json");
    expect(invalidInterval.exitCode).toBe(2);
    expect(invalidInterval.stderr).toContain(
      "argument --interval: invalid float value: 'later'",
    );

    rmSync(join(home, "board", "tasks", `${String(agent["task_id"])}.json`));
    const synchronized = await invokeJson("board", "sync");
    expect(synchronized).toEqual({
      ok: true,
      board: join(home, "board"),
      agents: 1,
      tasks: 1,
      plans: 0,
      messages: 0,
      leases: 0,
    });
    expect(existsSync(join(home, "board", "tasks", `${String(agent["task_id"])}.json`))).toBe(
      true,
    );
  });
});
