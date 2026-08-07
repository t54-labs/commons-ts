import {randomBytes, timingSafeEqual} from "node:crypto";
import {chmodSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import type {CommonsPaths} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function secureEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function setPrivateMode(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
}

export function createDaemonControlToken(paths: CommonsPaths): string {
  const token = randomBytes(32).toString("base64url");
  const temporary = `${paths.daemonToken}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${token}\n`, {encoding: "utf8", flag: "wx", mode: 0o600});
    setPrivateMode(temporary);
    renameSync(temporary, paths.daemonToken);
    setPrivateMode(paths.daemonToken);
    return token;
  } catch (error: unknown) {
    rmSync(temporary, {force: true});
    throw error;
  }
}

export function readDaemonControlToken(paths: CommonsPaths): string | null {
  try {
    const token = readFileSync(paths.daemonToken, "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/u.test(token) ? token : null;
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    throw error;
  }
}

export function daemonControlTokenMatches(expected: string, authorization: string): boolean {
  const prefix = "Bearer ";
  if (!authorization.startsWith(prefix)) return false;
  return secureEqual(expected, authorization.slice(prefix.length));
}

export function removeOwnedDaemonControlToken(paths: CommonsPaths, token: string): void {
  const current = readDaemonControlToken(paths);
  if (current !== null && secureEqual(current, token)) rmSync(paths.daemonToken, {force: true});
}
