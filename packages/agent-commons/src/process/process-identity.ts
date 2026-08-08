import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";

export interface ProcessInspection {
  alive: boolean | null;
  token: string | null;
  started_at_ms: number | null;
  state: string | null;
  command: string | null;
}

interface LinuxStat {
  state: string;
  started_ticks: string;
}

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function signalLiveness(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ESRCH") return false;
    if (nodeErrorCode(error) === "EPERM") return true;
    return null;
  }
}

function linuxProcfsAvailable(): boolean {
  if (process.platform !== "linux") return false;
  try {
    readFileSync("/proc/self/stat", "utf8");
    return true;
  } catch {
    return false;
  }
}

function parseLinuxStat(value: string): LinuxStat | null {
  const commandEnd = value.lastIndexOf(")");
  if (commandEnd < 0) return null;
  const fields = value.slice(commandEnd + 1).trim().split(/\s+/u);
  const state = fields[0];
  const startedTicks = fields[19];
  return state && startedTicks ? {state, started_ticks: startedTicks} : null;
}

function linuxInspection(pid: number, signaledAlive: boolean | null): ProcessInspection | null {
  if (!linuxProcfsAvailable()) return null;
  let stat: LinuxStat | null;
  try {
    stat = parseLinuxStat(readFileSync(`/proc/${String(pid)}/stat`, "utf8"));
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT" && signalLiveness(pid) === false) {
      return {alive: false, token: null, started_at_ms: null, state: null, command: null};
    }
    return {
      alive: signaledAlive,
      token: null,
      started_at_ms: null,
      state: null,
      command: null,
    };
  }
  if (stat === null) {
    return {
      alive: signaledAlive,
      token: null,
      started_at_ms: null,
      state: null,
      command: null,
    };
  }
  if (stat.state === "Z" || stat.state === "X") {
    return {
      alive: false,
      token: null,
      started_at_ms: null,
      state: stat.state,
      command: null,
    };
  }
  let bootId = "";
  try {
    bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    bootId = "";
  }
  let command = "";
  try {
    command = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8")
      .split("\0")
      .filter(Boolean)
      .join(" ")
      .trim();
  } catch {
    command = "";
  }
  const tokenSource = bootId ? `${bootId}\0${stat.started_ticks}` : "";
  return {
    alive: true,
    token: tokenSource
      ? createHash("sha256")
        .update(`linux\0${String(pid)}\0${tokenSource}`)
        .digest("hex")
      : null,
    // procfs inode ctime is observation-dependent and is not the process start
    // time. Linux ownership uses the boot-id/start-ticks token instead.
    started_at_ms: null,
    state: stat.state,
    command: command || null,
  };
}

function trustedPsExecutable(): string | null {
  return ["/bin/ps", "/usr/bin/ps"].find(existsSync) ?? null;
}

function psOutput(pid: number, field: "stat" | "lstart" | "command"): string {
  const executable = trustedPsExecutable();
  if (executable === null) return "";
  const result = spawnSync(executable, ["-p", String(pid), "-o", `${field}=`], {
    encoding: "utf8",
    env: {LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin"},
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 1_000,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

function posixInspection(pid: number, signaledAlive: boolean | null): ProcessInspection {
  const state = psOutput(pid, "stat").split(/\s+/u)[0] ?? "";
  if (state.startsWith("Z") || state.startsWith("X")) {
    return {alive: false, token: null, started_at_ms: null, state, command: null};
  }
  const started = psOutput(pid, "lstart");
  const command = psOutput(pid, "command");
  const startedAt = Date.parse(started);
  return {
    alive: signaledAlive,
    token: started
      ? createHash("sha256")
        .update(`${process.platform}\0${String(pid)}\0${started}\0${command}`)
        .digest("hex")
      : null,
    started_at_ms: Number.isFinite(startedAt) ? startedAt : null,
    state: state || null,
    command: command || null,
  };
}

function windowsInspection(pid: number, signaledAlive: boolean | null): ProcessInspection {
  const systemRoot = process.env["SystemRoot"] ?? process.env["WINDIR"] ?? "C:\\Windows";
  const executable = join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (!existsSync(executable)) {
    return {alive: signaledAlive, token: null, started_at_ms: null, state: null, command: null};
  }
  const result = spawnSync(executable, [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `(Get-Process -Id ${String(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
  ], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 1_000,
    windowsHide: true,
  });
  const started = result.status === 0 ? result.stdout.trim() : "";
  return {
    alive: signaledAlive,
    token: started
      ? createHash("sha256")
        .update(`win32\0${String(pid)}\0${started}`)
        .digest("hex")
      : null,
    started_at_ms: null,
    state: null,
    command: null,
  };
}

export function inspectProcess(pid: number): ProcessInspection {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return {alive: false, token: null, started_at_ms: null, state: null, command: null};
  }
  const signaledAlive = signalLiveness(pid);
  if (signaledAlive === false) {
    return {alive: false, token: null, started_at_ms: null, state: null, command: null};
  }
  if (process.platform === "linux") {
    return linuxInspection(pid, signaledAlive) ?? {
      alive: signaledAlive,
      token: null,
      started_at_ms: null,
      state: null,
      command: null,
    };
  }
  if (process.platform === "win32") return windowsInspection(pid, signaledAlive);
  return posixInspection(pid, signaledAlive);
}
