import {spawn, type ChildProcess} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {processExists, stopProcessTree} from "../src/process-cleanup.ts";

const temporaryDirectories: string[] = [];
const processes = new Set<ChildProcess>();
const processIds = new Set<number>();

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!existsSync(path)) throw new Error(`timed out waiting for ${path}`);
}

afterEach(async () => {
  await Promise.all(
    [...processes].map(async (child) =>
      stopProcessTree(child, {forceWaitMs: 1_000, graceMs: 100}).catch(() => undefined),
    ),
  );
  processes.clear();
  for (const pid of processIds) {
    if (!processExists(pid)) continue;
    try {
      process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The process exited between checks.
      }
    }
  }
  processIds.clear();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("demo process-tree cleanup", () => {
  it("kills an independently detached descendant after its parent exits", async () => {
    const root = mkdtempSync(join(tmpdir(), "commons-demo-cleanup-test-"));
    temporaryDirectories.push(root);
    const pidFile = join(root, "descendant.pid");
    const descendantScript = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    const parentScript = `
      const {spawn} = require("node:child_process");
      const {writeFileSync} = require("node:fs");
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendantScript)}], {
        detached: true,
        stdio: "ignore",
      });
      writeFileSync(process.argv[1], String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ["-e", parentScript, pidFile], {
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    processes.add(parent);
    await waitForFile(pidFile);
    const descendantPid = Number(readFileSync(pidFile, "utf8"));
    processIds.add(descendantPid);
    expect(processExists(descendantPid)).toBe(true);

    await stopProcessTree(parent, {forceWaitMs: 2_000, graceMs: 200});
    processes.delete(parent);

    expect(processExists(descendantPid)).toBe(false);
  });
});
