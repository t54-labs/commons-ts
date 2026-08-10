import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {afterEach, describe, expect, it} from "vitest";
import {
  createPrivateFileAtomically,
  readBoundedTextFile,
  writePrivateFileAtomically,
} from "../src/config/index.js";
import type {AtomicFileWriteFaultBoundary} from "../src/config/index.js";
import {CommonsError} from "../src/contracts/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-config-filesystem-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("private atomic configuration files", () => {
  it("preserves the previous file at every pre-publication fault boundary", () => {
    const root = makeTemporaryDirectory();
    const directory = join(root, "configuration");
    const path = join(directory, "state.json");
    writePrivateFileAtomically(path, "previous\n");
    chmodSync(directory, 0o755);
    const boundaries: AtomicFileWriteFaultBoundary[] = ["after-write", "before-publish"];

    for (const faultBoundary of boundaries) {
      expect(() =>
        writePrivateFileAtomically(path, "replacement\n", {
          faultInjector: (boundary) => {
            if (boundary === faultBoundary) throw new Error(`injected-${faultBoundary}`);
          },
        }),
      ).toThrow(`injected-${faultBoundary}`);
      expect(readFileSync(path, "utf8")).toBe("previous\n");
      expect(readdirSync(directory)).toEqual(["state.json"]);
    }

    writePrivateFileAtomically(path, "replacement\n");
    expect(readFileSync(path, "utf8")).toBe("replacement\n");
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("publishes defaults only when the destination is absent", () => {
    const root = makeTemporaryDirectory();
    const path = join(root, "home", "config.toml");

    expect(createPrivateFileAtomically(path, "first\n")).toBe(true);
    expect(createPrivateFileAtomically(path, "second\n")).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("first\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it.runIf(process.platform !== "win32")(
    "fails closed when a write destination parent is replaced before publication",
    () => {
      const root = makeTemporaryDirectory();
      const directory = join(root, "configuration");
      const movedDirectory = join(root, "configuration-original");
      const path = join(directory, "state.json");
      writePrivateFileAtomically(path, "previous\n");

      expect(() =>
        writePrivateFileAtomically(path, "replacement\n", {
          faultInjector: (boundary) => {
            if (boundary !== "before-publish") return;
            renameSync(directory, movedDirectory);
            mkdirSync(directory, {mode: 0o700});
            writeFileSync(join(directory, "sentinel"), "replacement-directory\n", {mode: 0o600});
          },
        }),
      ).toThrowError(expect.objectContaining({code: "unsafe_config_directory"}));

      expect(readFileSync(join(movedDirectory, "state.json"), "utf8")).toBe("previous\n");
      expect(readFileSync(join(directory, "sentinel"), "utf8")).toBe(
        "replacement-directory\n",
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "fails closed when a create-if-absent parent is replaced before publication",
    () => {
      const root = makeTemporaryDirectory();
      const directory = join(root, "home");
      const movedDirectory = join(root, "home-original");
      const path = join(directory, "config.toml");

      expect(() =>
        createPrivateFileAtomically(path, "default\n", {
          faultInjector: (boundary) => {
            if (boundary !== "before-publish") return;
            renameSync(directory, movedDirectory);
            mkdirSync(directory, {mode: 0o700});
            writeFileSync(join(directory, "sentinel"), "replacement-directory\n", {mode: 0o600});
          },
        }),
      ).toThrowError(expect.objectContaining({code: "unsafe_config_directory"}));

      expect(readdirSync(directory)).toEqual(["sentinel"]);
      expect(existsSync(join(movedDirectory, "config.toml"))).toBe(false);
    },
  );

  it("bounds reads and reports missing files without creating state", () => {
    const root = makeTemporaryDirectory();
    const exact = join(root, "exact.txt");
    const oversized = join(root, "oversized.txt");
    writeFileSync(exact, "12345678", "utf8");
    writeFileSync(oversized, "123456789", "utf8");

    expect(readBoundedTextFile(exact, {maximumBytes: 8})).toBe("12345678");
    expect(
      readBoundedTextFile(join(root, "missing.txt"), {
        maximumBytes: 8,
        allowMissing: true,
      }),
    ).toBeNull();
    expect(() => readBoundedTextFile(oversized, {maximumBytes: 8})).toThrowError(
      expect.objectContaining<Partial<CommonsError>>({
        code: "config_file_too_large",
        details: {path: oversized, maximum_bytes: 8, actual_bytes: 9},
      }),
    );
  });

  it.runIf(process.platform !== "win32")("does not follow configuration symlinks", () => {
    const root = makeTemporaryDirectory();
    const target = join(root, "target.txt");
    const link = join(root, "link.txt");
    writeFileSync(target, "private\n", "utf8");
    symlinkSync(target, link);

    expect(() => readBoundedTextFile(link, {maximumBytes: 32})).toThrowError(
      expect.objectContaining<Partial<CommonsError>>({code: "unsafe_config_file"}),
    );
    expect(
      readBoundedTextFile(link, {
        maximumBytes: 32,
        followSymbolicLinks: true,
        requireCurrentUser: false,
        requireSingleLink: false,
      }),
    ).toBe("private\n");
  });

  it.runIf(process.platform !== "win32")("rejects a configuration FIFO without blocking", async () => {
    const path = join(makeTemporaryDirectory(), "config.fifo");
    execFileSync("mkfifo", [path]);
    const moduleUrl = new URL("../dist/config/filesystem.js", import.meta.url).href;
    const source = String.raw`
      const {parentPort, workerData} = require("node:worker_threads");
      void import(workerData.moduleUrl).then(({readBoundedTextFile}) => {
        try {
          readBoundedTextFile(workerData.path, {maximumBytes: 1024});
          parentPort.postMessage({ok: true});
        } catch (error) {
          parentPort.postMessage({ok: false, code: error && error.code});
        }
      });
    `;
    const worker = new Worker(source, {eval: true, workerData: {moduleUrl, path}});
    try {
      const result = await Promise.race([
        new Promise<Record<string, unknown>>((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("configuration FIFO read blocked")), 1_000),
        ),
      ]);
      expect(result).toEqual({ok: false, code: "unsafe_config_file"});
    } finally {
      await worker.terminate();
    }
  });
});
import {execFileSync} from "node:child_process";
