import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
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
});
