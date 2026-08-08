import {spawnSync, type ChildProcess} from "node:child_process";

export interface StopProcessTreeOptions {
  forceWaitMs?: number;
  graceMs?: number;
  knownDescendants?: Iterable<number>;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function descendantProcessIds(rootPid: number): number[] {
  if (process.platform === "win32") return [];
  const result = spawnSync("ps", ["-axo", "pid=,ppid="], {
    encoding: "utf8",
    killSignal: "SIGKILL",
    timeout: 2_000,
  });
  if (result.status !== 0 || result.error) return [];
  const children = new Map<number, number[]>();
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const siblings = children.get(parentPid) ?? [];
    siblings.push(pid);
    children.set(parentPid, siblings);
  }
  const descendants: number[] = [];
  const pending = [...(children.get(rootPid) ?? [])];
  while (pending.length > 0) {
    const pid = pending.shift();
    if (pid === undefined) continue;
    descendants.push(pid);
    pending.push(...(children.get(pid) ?? []));
  }
  return descendants;
}

function signalProcessTreeRoot(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])], {
      stdio: "ignore",
      timeout: 2_000,
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // The process has already exited.
    }
  }
}

async function waitForClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return Promise.race([
    new Promise<boolean>((resolve) => child.once("close", () => resolve(true))),
    delay(timeoutMs).then(() => false),
  ]);
}

async function waitForProcessesToExit(pids: Iterable<number>, timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let remaining = [...new Set(pids)].filter(processExists);
  while (remaining.length > 0 && Date.now() < deadline) {
    await delay(25);
    remaining = remaining.filter(processExists);
  }
  return remaining;
}

export async function stopProcessTree(
  child: ChildProcess,
  options: StopProcessTreeOptions = {},
): Promise<void> {
  const rootPid = child.pid;
  const descendants = new Set(options.knownDescendants ?? []);
  if (rootPid !== undefined && processExists(rootPid)) {
    for (const pid of descendantProcessIds(rootPid)) descendants.add(pid);
  }

  const graceMs = options.graceMs ?? 7_000;
  const forceWaitMs = options.forceWaitMs ?? 2_000;
  const running = child.exitCode === null && child.signalCode === null;
  if (running && rootPid !== undefined) signalProcessTreeRoot(rootPid, "SIGTERM");
  const closedGracefully = running ? await waitForClose(child, graceMs) : true;

  if (rootPid !== undefined && !closedGracefully) {
    for (const pid of descendantProcessIds(rootPid)) descendants.add(pid);
    signalProcessTreeRoot(rootPid, "SIGKILL");
  }
  for (const pid of [...descendants].reverse()) {
    if (processExists(pid)) signalProcessTreeRoot(pid, "SIGKILL");
  }

  if (!closedGracefully && !(await waitForClose(child, forceWaitMs))) {
    throw new Error(`process ${String(rootPid ?? "unknown")} did not close after forced termination`);
  }
  const survivors = await waitForProcessesToExit(descendants, forceWaitMs);
  if (survivors.length > 0) {
    throw new Error(`descendant processes survived termination: ${survivors.join(", ")}`);
  }
}
