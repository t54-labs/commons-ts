import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, ensureBaseDirectories} from "../src/config/index.js";
import {
  createDaemonControlToken,
  daemonControlTokenMatches,
  readDaemonControlToken,
  removeOwnedDaemonControlToken,
} from "../src/daemon/index.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, {force: true, recursive: true});
});

describe("daemon control token", () => {
  it("is private, rotates atomically, and removes only the owned generation", () => {
    const home = mkdtempSync(join(tmpdir(), "commons-daemon-token-test-"));
    directories.push(home);
    const paths = createCommonsPaths({COMMONS_HOME: home});
    ensureBaseDirectories(paths);

    const first = createDaemonControlToken(paths);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(readDaemonControlToken(paths)).toBe(first);
    expect(statSync(paths.daemonToken).mode & 0o777).toBe(0o600);
    expect(daemonControlTokenMatches(first, `Bearer ${first}`)).toBe(true);
    expect(daemonControlTokenMatches(first, "Bearer wrong")).toBe(false);

    const second = createDaemonControlToken(paths);
    expect(second).not.toBe(first);
    removeOwnedDaemonControlToken(paths, first);
    expect(readFileSync(paths.daemonToken, "utf8").trim()).toBe(second);
    removeOwnedDaemonControlToken(paths, second);
    expect(existsSync(paths.daemonToken)).toBe(false);
  });

  it("does not accept malformed local token state", () => {
    const home = mkdtempSync(join(tmpdir(), "commons-daemon-token-invalid-test-"));
    directories.push(home);
    const paths = createCommonsPaths({COMMONS_HOME: home});
    ensureBaseDirectories(paths);
    writeFileSync(paths.daemonToken, "not-a-token\n", {encoding: "utf8", mode: 0o600});
    expect(readDaemonControlToken(paths)).toBeNull();
  });
});
