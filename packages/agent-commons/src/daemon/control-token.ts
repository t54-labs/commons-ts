import {randomBytes, timingSafeEqual} from "node:crypto";
import {rmSync} from "node:fs";
import type {CommonsPaths} from "../config/index.js";
import {writePrivateFileAtomically} from "../config/filesystem.js";
import {readBoundedDaemonTextFile} from "./bounded-file.js";

const maximumDaemonTokenBytes = 4_096;

function secureEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

export function createDaemonControlToken(paths: CommonsPaths): string {
  const token = randomBytes(32).toString("base64url");
  writePrivateFileAtomically(paths.daemonToken, `${token}\n`);
  return token;
}

export function readDaemonControlToken(paths: CommonsPaths): string | null {
  const token = readBoundedDaemonTextFile(
    paths.daemonToken,
    maximumDaemonTokenBytes,
  )?.trim();
  return token !== undefined && /^[A-Za-z0-9_-]{43}$/u.test(token)
    ? token
    : null;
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
