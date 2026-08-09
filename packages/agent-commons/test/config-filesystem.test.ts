import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  createPrivateFileAtomically,
  writePrivateFileAtomically,
} from "../src/config/index.js";
import type {AtomicFileWriteFaultBoundary} from "../src/config/index.js";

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
});
