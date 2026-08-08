import {spawn, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const commonsCli = join(packageRoot, "dist", "cli", "commons.js");
const temporaryDirectories: string[] = [];
const processes: ChildProcess[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-console-cli-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
  await exited.finally(() => clearTimeout(timer));
}

async function waitForAddress(child: ChildProcess, output: () => string): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const match = output().match(/commons relay listening on (http:\/\/[^\s]+)/u);
    if (match?.[1]) return match[1];
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Relay exited before listening: ${output()}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Timed out waiting for Relay address: ${output()}`);
}

function sessionCookie(response: Response): string {
  const value = response.headers.get("set-cookie");
  expect(value).toContain("commons_console_session=");
  return value!.split(";", 1)[0]!;
}

afterEach(async () => {
  for (const child of processes.splice(0)) await stopChild(child);
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("commons relay serve Console configuration", () => {
  it("applies split Console credentials and workspace metadata through the production CLI", async () => {
    const home = makeTemporaryDirectory();
    let stdout = "";
    let stderr = "";
    const child = spawn(process.execPath, [commonsCli, "relay", "serve", "--port", "0"], {
      cwd: home,
      env: {
        ...process.env,
        COMMONS_HOME: home,
        COMMONS_RELAY_TOKEN: "relay-cli-token",
        COMMONS_CONSOLE_TOKEN: "console-cli-token",
        COMMONS_WORKSPACE_ID: "cli-workspace",
        COMMONS_WORKSPACE_NAME: "CLI Workspace",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    processes.push(child);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const url = await waitForAddress(child, () => `${stdout}\n${stderr}`);
    const relayTokenLogin = await fetch(`${url}/v1/console/session`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({token: "relay-cli-token"}),
    });
    expect(relayTokenLogin.status).toBe(401);

    const consoleTokenLogin = await fetch(`${url}/v1/console/session`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({token: "console-cli-token"}),
    });
    expect(consoleTokenLogin.status).toBe(200);
    const overview = await fetch(`${url}/v1/console/overview`, {
      headers: {Cookie: sessionCookie(consoleTokenLogin)},
    });
    expect(overview.status).toBe(200);
    expect(await overview.json()).toMatchObject({
      workspace: {id: "cli-workspace", name: "CLI Workspace"},
    });
  });
});
