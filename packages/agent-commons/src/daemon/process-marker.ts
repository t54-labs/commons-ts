import {rmSync} from "node:fs";
import type {CommonsPaths} from "../config/index.js";
import {writePrivateFileAtomically} from "../config/filesystem.js";
import {inspectProcess} from "../process/process-identity.js";
import {readBoundedDaemonTextFile} from "./bounded-file.js";

const maximumDaemonProcessMarkerBytes = 4_096;

interface DaemonProcessMarkerBase {
  pid: number;
  process_token: string;
  created_at: string;
}

export interface DaemonProcessMarkerV1 extends DaemonProcessMarkerBase {
  version: 1;
}

export interface DaemonProcessMarkerV2 extends DaemonProcessMarkerBase {
  version: 2;
  package_version: string;
}

export type DaemonProcessMarker = DaemonProcessMarkerV1 | DaemonProcessMarkerV2;

export function daemonProcessMarkerPath(paths: CommonsPaths): string {
  return `${paths.daemonPid}.identity`;
}

function validPackageVersion(value: unknown): value is string {
  return typeof value === "string"
    && /^[^\u0000-\u001f\u007f]{1,128}$/u.test(value);
}

function parseMarker(value: unknown): DaemonProcessMarker | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    (candidate["version"] !== 1 && candidate["version"] !== 2)
    || !Number.isSafeInteger(candidate["pid"])
    || Number(candidate["pid"]) <= 1
    || typeof candidate["process_token"] !== "string"
    || !/^[0-9a-f]{64}$/u.test(candidate["process_token"])
    || typeof candidate["created_at"] !== "string"
  ) {
    return null;
  }
  const packageVersion = candidate["package_version"];
  if (candidate["version"] === 2 && !validPackageVersion(packageVersion)) {
    return null;
  }
  if (candidate["version"] === 2) {
    return {
      version: 2,
      pid: Number(candidate["pid"]),
      process_token: candidate["process_token"],
      package_version: packageVersion as string,
      created_at: candidate["created_at"],
    };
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
    const content = readBoundedDaemonTextFile(
      daemonProcessMarkerPath(paths),
      maximumDaemonProcessMarkerBytes,
    );
    return content === null ? null : parseMarker(JSON.parse(content) as unknown);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function writeDaemonProcessMarker(
  paths: CommonsPaths,
  pid: number,
  packageVersion: string,
): DaemonProcessMarkerV2 {
  if (!validPackageVersion(packageVersion)) {
    throw new Error("commonsd package version is invalid");
  }
  const inspection = inspectProcess(pid);
  if (inspection.alive !== true || inspection.token === null) {
    throw new Error("commonsd process identity is unavailable");
  }
  const marker: DaemonProcessMarkerV2 = {
    version: 2,
    pid,
    process_token: inspection.token,
    package_version: packageVersion,
    created_at: new Date().toISOString(),
  };
  writePrivateFileAtomically(daemonProcessMarkerPath(paths), `${JSON.stringify(marker)}\n`);
  return marker;
}

export function writeDaemonPidFile(paths: CommonsPaths, pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid commonsd process id");
  writePrivateFileAtomically(paths.daemonPid, String(pid));
}

export function daemonMarkerMatchesPackage(
  marker: DaemonProcessMarker,
  packageVersion: string,
): boolean {
  return marker.version === 2 && marker.package_version === packageVersion;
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
