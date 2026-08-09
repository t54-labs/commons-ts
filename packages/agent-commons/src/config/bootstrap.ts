import {chmodSync} from "node:fs";
import type {CommonsPaths} from "./paths.js";
import {ensureBaseDirectories} from "./paths.js";
import {createPrivateFileAtomically, isPermissionError} from "./filesystem.js";

export const DEFAULT_COMMONS_CONFIG = `[daemon]
host = "127.0.0.1"
port = 8765

[policy]
default_lease_ttl = "30m"
stale_agent_after = "90s"
`;

export function ensureDefaultCommonsConfig(paths: CommonsPaths): {created: boolean; path: string} {
  ensureBaseDirectories(paths);
  const created = createPrivateFileAtomically(paths.config, DEFAULT_COMMONS_CONFIG);
  try {
    chmodSync(paths.config, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
  return {created, path: paths.config};
}
