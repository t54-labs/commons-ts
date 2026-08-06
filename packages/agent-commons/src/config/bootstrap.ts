import {chmodSync, writeFileSync} from "node:fs";
import type {CommonsPaths} from "./paths.js";
import {ensureBaseDirectories} from "./paths.js";
import {isPermissionError} from "./filesystem.js";

export const DEFAULT_COMMONS_CONFIG = `[daemon]
host = "127.0.0.1"
port = 8765

[policy]
default_lease_ttl = "30m"
stale_agent_after = "90s"
`;

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

export function ensureDefaultCommonsConfig(paths: CommonsPaths): {created: boolean; path: string} {
  ensureBaseDirectories(paths);
  let created = false;
  try {
    writeFileSync(paths.config, DEFAULT_COMMONS_CONFIG, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    created = true;
  } catch (error: unknown) {
    if (nodeErrorCode(error) !== "EEXIST") throw error;
  }
  try {
    chmodSync(paths.config, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
  return {created, path: paths.config};
}
