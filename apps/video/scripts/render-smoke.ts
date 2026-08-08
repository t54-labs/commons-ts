import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {verifyMp4, verifyStill} from "./verify-render.ts";

const videoRoot = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const remotionExecutable = join(
  repositoryRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "remotion.cmd" : "remotion",
);
const temporaryDirectory = mkdtempSync(join(tmpdir(), "commons-remotion-smoke-"));
const activeRuns = new Map<number, TrackedRun>();

interface ProcessRow {
  pid: number;
  parentPid: number;
  processGroup: number;
}

interface TrackedRun {
  rootPid: number;
  pids: Set<number>;
  processGroups: Set<number>;
}

const representativeFrames = [
  ["collision", 82],
  ["product", 232],
  ["identity", 405],
  ["lease", 630],
  ["handoff", 855],
  ["console", 1095],
  ["topology", 1335],
  ["closing", 1545],
] as const;

function boundedTimeout(environmentName: string, maximumMs: number): number {
  const raw = process.env[environmentName];
  if (raw === undefined) return maximumMs;
  const value = Number(raw);
  assert.ok(
    Number.isInteger(value) && value > 0 && value <= maximumMs,
    `${environmentName} must be an integer from 1 through ${maximumMs}`,
  );
  return value;
}

const stillTimeoutMs = boundedTimeout("COMMONS_VIDEO_STILL_TIMEOUT_MS", 120_000);
const encodeTimeoutMs = boundedTimeout("COMMONS_VIDEO_ENCODE_TIMEOUT_MS", 240_000);

function boundedAppend(current: string, chunk: Buffer): string {
  return `${current}${chunk.toString("utf8")}`.slice(-32_000);
}

function readProcessTable(): ProcessRow[] {
  if (process.platform === "win32") return [];
  const output = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  return output
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => ({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      processGroup: Number(match[3]),
    }));
}

function refreshTrackedRun(run: TrackedRun): void {
  let changed = true;
  const rows = readProcessTable();
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!run.pids.has(row.parentPid) || run.pids.has(row.pid)) continue;
      run.pids.add(row.pid);
      if (row.processGroup > 0) run.processGroups.add(row.processGroup);
      changed = true;
    }
  }
}

function trySignal(identifier: number, signal: NodeJS.Signals): void {
  try {
    process.kill(identifier, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

function signalTrackedRun(run: TrackedRun, signal: NodeJS.Signals): void {
  refreshTrackedRun(run);
  if (process.platform !== "win32") {
    for (const group of run.processGroups) trySignal(-group, signal);
  }
  for (const pid of run.pids) trySignal(pid, signal);
}

async function terminateTrackedRun(run: TrackedRun): Promise<void> {
  signalTrackedRun(run, "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 750));
  signalTrackedRun(run, "SIGKILL");
}

async function runRemotion(arguments_: readonly string[], timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(remotionExecutable, arguments_, {
      cwd: videoRoot,
      detached: process.platform !== "win32",
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.ok(child.pid, "Remotion child process has no PID");
    const pid = child.pid;
    const run: TrackedRun = {
      rootPid: pid,
      pids: new Set([pid]),
      processGroups: new Set(process.platform === "win32" ? [] : [pid]),
    };
    activeRuns.set(pid, run);
    const processTracker = setInterval(() => refreshTrackedRun(run), 100);
    processTracker.unref();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let termination: Promise<void> | undefined;
    const terminate = () => {
      termination ??= terminateTrackedRun(run);
      return termination;
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = boundedAppend(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = boundedAppend(stderr, chunk);
    });

    const timeout = setTimeout(() => {
      timedOut = true;
      void terminate();
    }, timeoutMs);
    timeout.unref();

    child.once("error", (error) => {
      clearTimeout(timeout);
      clearInterval(processTracker);
      void terminate().finally(() => {
        activeRuns.delete(pid);
        reject(error);
      });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      clearInterval(processTracker);
      refreshTrackedRun(run);
      void terminate().finally(() => {
        activeRuns.delete(pid);
        if (timedOut) {
          reject(new Error(`Remotion exceeded ${timeoutMs}ms.\n${stderr || stdout}`));
        } else if (code !== 0) {
          reject(
            new Error(
              `Remotion exited with code ${String(code)} signal ${String(signal)}.\n${stderr || stdout}`,
            ),
          );
        } else {
          resolve();
        }
      });
    });
  });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    for (const run of activeRuns.values()) signalTrackedRun(run, "SIGKILL");
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
}

try {
  for (const [scene, frame] of representativeFrames) {
    const outputPath = join(temporaryDirectory, `${scene}.png`);
    await runRemotion(
      ["still", "src/index.ts", "CommonsIntroduction", outputPath, `--frame=${frame}`],
      stillTimeoutMs,
    );
    await verifyStill(outputPath, scene);
    process.stdout.write(`Verified ${scene} at frame ${frame}.\n`);
  }

  const encodedOutput = join(temporaryDirectory, "audio-video-smoke.mp4");
  await runRemotion(
    [
      "render",
      "src/index.ts",
      "CommonsIntroduction",
      encodedOutput,
      "--frames=300-329",
      "--codec=h264",
      "--audio-codec=aac",
      "--pixel-format=yuv420p",
      "--crf=28",
      "--concurrency=1",
    ],
    encodeTimeoutMs,
  );
  verifyMp4(encodedOutput);
  process.stdout.write("Verified bounded H.264/AAC smoke video.\n");
} finally {
  await Promise.all([...activeRuns.values()].map((run) => terminateTrackedRun(run)));
  rmSync(temporaryDirectory, {force: true, recursive: true});
}
