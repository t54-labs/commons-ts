import {randomBytes} from "node:crypto";
import {chmodSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import type {CommonsPaths} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {inspectProcess} from "../process/process-identity.js";

export interface DaemonProcessMarker {
  version: 1;
  pid: number;
  process_token: string;
  created_at: string;
}

export function daemonProcessMarkerPath(paths: CommonsPaths): string {
  return `${paths.daemonPid}.identity`;
}

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function setPrivateMode(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
}

function writePrivateAtomic(path: string, content: string): void {
  const temporary = `${path}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, {encoding: "utf8", flag: "wx", mode: 0o600});
    setPrivateMode(temporary);
    renameSync(temporary, path);
    setPrivateMode(path);
  } catch (error: unknown) {
    rmSync(temporary, {force: true});
    throw error;
  }
}

function parseMarker(value: unknown): DaemonProcessMarker | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    candidate["version"] !== 1
    || !Number.isSafeInteger(candidate["pid"])
    || Number(candidate["pid"]) <= 1
    || typeof candidate["process_token"] !== "string"
    || !/^[0-9a-f]{64}$/u.test(candidate["process_token"])
    || typeof candidate["created_at"] !== "string"
  ) {
    return null;
  }
  return {
    version: 1,
    pid: Number(candidate["pid"]),
    process_token: candidate["process_token"],
    created_at: candidate["created_at"],
  };
}

export function readDaemonProcessMarker(paths: CommonsPaths): DaemonProcessMarker | null {
  try {
    return parseMarker(JSON.parse(readFileSync(daemonProcessMarkerPath(paths), "utf8")) as unknown);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function writeDaemonProcessMarker(paths: CommonsPaths, pid: number): DaemonProcessMarker {
  const inspection = inspectProcess(pid);
  if (inspection.alive !== true || inspection.token === null) {
    throw new Error("commonsd process identity is unavailable");
  }
  const marker: DaemonProcessMarker = {
    version: 1,
    pid,
    process_token: inspection.token,
    created_at: new Date().toISOString(),
  };
  writePrivateAtomic(daemonProcessMarkerPath(paths), `${JSON.stringify(marker)}\n`);
  return marker;
}

export function writeDaemonPidFile(paths: CommonsPaths, pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid commonsd process id");
  writePrivateAtomic(paths.daemonPid, String(pid));
}

export function daemonMarkerMatchesProcess(marker: DaemonProcessMarker): boolean {
  const inspection = inspectProcess(marker.pid);
  return inspection.alive === true && inspection.token === marker.process_token;
}

export function removeOwnedDaemonProcessMarker(
  paths: CommonsPaths,
  marker: DaemonProcessMarker,
): void {
  const current = readDaemonProcessMarker(paths);
  if (
    current?.pid === marker.pid
    && current.process_token === marker.process_token
  ) {
    rmSync(daemonProcessMarkerPath(paths), {force: true});
  }
}
