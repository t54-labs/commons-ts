import {execFileSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {afterEach, describe, expect, it} from "vitest";
import {CommonsError} from "../src/contracts/index.js";
import {
  MAX_CLI_FILE_INPUT_BYTES,
  readCliFileInput,
} from "../src/cli/file-input.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-file-input-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

function read(path: string): string {
  return readCliFileInput(path, {
    label: "fixture file",
    unreadableCode: "fixture_file_unreadable",
    tooLargeCode: "fixture_file_too_large",
  });
}

describe("bounded CLI file input", () => {
  it("accepts a regular file at the exact byte limit", () => {
    const path = join(makeTemporaryDirectory(), "exact.txt");
    writeFileSync(path, Buffer.alloc(MAX_CLI_FILE_INPUT_BYTES, 0x61));

    const result = read(path);

    expect(Buffer.byteLength(result)).toBe(MAX_CLI_FILE_INPUT_BYTES);
    expect(result.startsWith("a")).toBe(true);
    expect(result.endsWith("a")).toBe(true);
  });

  it("rejects files above the limit without reading their complete contents", () => {
    const path = join(makeTemporaryDirectory(), "oversized.txt");
    writeFileSync(path, "", "utf8");
    truncateSync(path, MAX_CLI_FILE_INPUT_BYTES + 1);

    expect(() => read(path)).toThrowError(
      expect.objectContaining<Partial<CommonsError>>({
        code: "fixture_file_too_large",
        details: {
          file: path,
          maximum_bytes: MAX_CLI_FILE_INPUT_BYTES,
          actual_bytes: MAX_CLI_FILE_INPUT_BYTES + 1,
        },
      }),
    );
  });

  it("rejects non-regular and missing paths with the caller's stable code", () => {
    const root = makeTemporaryDirectory();
    const directory = join(root, "directory");
    mkdirSync(directory);

    for (const path of [directory, join(root, "missing.txt")]) {
      expect(() => read(path)).toThrowError(
        expect.objectContaining<Partial<CommonsError>>({
          code: "fixture_file_unreadable",
          details: {file: path},
        }),
      );
    }
  });

  it.runIf(process.platform !== "win32")("rejects a FIFO without waiting for a writer", async () => {
    const path = join(makeTemporaryDirectory(), "input.fifo");
    execFileSync("mkfifo", [path]);
    const moduleUrl = new URL("../dist/cli/file-input.js", import.meta.url).href;
    const source = String.raw`
      const {parentPort, workerData} = require("node:worker_threads");
      void import(workerData.moduleUrl).then(({readCliFileInput}) => {
        try {
          readCliFileInput(workerData.path, {
            label: "fixture file",
            unreadableCode: "fixture_file_unreadable",
            tooLargeCode: "fixture_file_too_large",
          });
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
          setTimeout(() => reject(new Error("FIFO read blocked")), 1_000),
        ),
      ]);
      expect(result).toEqual({ok: false, code: "fixture_file_unreadable"});
    } finally {
      await worker.terminate();
    }
  });
});
