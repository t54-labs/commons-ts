import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, ensureBaseDirectories} from "../src/config/index.js";
import {CommonsError} from "../src/contracts/index.js";
import {
  daemonLogs,
  MAX_DAEMON_LOG_BYTES,
  MAX_DAEMON_LOG_LINES,
} from "../src/daemon/control.js";
import {readDaemonControlToken} from "../src/daemon/control-token.js";
import {
  daemonProcessMarkerPath,
  readDaemonProcessMarker,
} from "../src/daemon/process-marker.js";

const temporaryDirectories: string[] = [];

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "commons-daemon-bounds-test-"));
  temporaryDirectories.push(home);
  const paths = createCommonsPaths({COMMONS_HOME: home});
  ensureBaseDirectories(paths);
  return {home, paths, log: join(paths.logs, "commonsd.log")};
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("bounded daemon control files", () => {
  it("reads only the bounded complete tail of a large daemon log", () => {
    const {paths, log} = fixture();
    writeFileSync(log, `${"x".repeat(MAX_DAEMON_LOG_BYTES + 128)}\nTAIL-SENTINEL\n`);

    expect(daemonLogs(paths, MAX_DAEMON_LOG_LINES)).toEqual({
      ok: true,
      path: log,
      lines: ["TAIL-SENTINEL"],
    });
  });

  it("caps requested line counts and rejects negative counts", () => {
    const {paths, log} = fixture();
    const lineCount = MAX_DAEMON_LOG_LINES + 5;
    writeFileSync(
      log,
      `${Array.from({length: lineCount}, (_, index) => `line-${String(index)}`).join("\n")}\n`,
    );

    const result = daemonLogs(paths, lineCount);
    expect(result.lines).toHaveLength(MAX_DAEMON_LOG_LINES);
    expect(result.lines[0]).toBe("line-5");
    expect(result.lines.at(-1)).toBe(`line-${String(lineCount - 1)}`);
    expect(() => daemonLogs(paths, -1)).toThrowError(
      expect.objectContaining<Partial<CommonsError>>({
        code: "invalid_daemon_log_lines",
      }),
    );
  });

  it.runIf(process.platform !== "win32")("rejects a symbolic daemon log", () => {
    const {home, paths, log} = fixture();
    const external = join(home, "external.log");
    writeFileSync(external, "external\n");
    symlinkSync(external, log);

    expect(() => daemonLogs(paths)).toThrowError(
      expect.objectContaining<Partial<CommonsError>>({code: "unsafe_daemon_log"}),
    );
  });

  it("treats oversized token and process marker files as invalid metadata", () => {
    const {paths} = fixture();
    writeFileSync(paths.daemonToken, "x".repeat(4_097), {mode: 0o600});
    writeFileSync(daemonProcessMarkerPath(paths), "x".repeat(4_097), {mode: 0o600});

    expect(readDaemonControlToken(paths)).toBeNull();
    expect(readDaemonProcessMarker(paths)).toBeNull();
  });
});
