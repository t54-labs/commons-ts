import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, beforeAll, describe, expect, it} from "vitest";
import {commandManifest} from "../src/cli/manifest.js";

interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  wroteState: boolean;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const temporaryDirectories: string[] = [];

function isolatedEnvironment(root: string, home: string): NodeJS.ProcessEnv {
  const sensitiveName = /(^|_)(AUTH|COOKIE|CREDENTIALS?|PASS(?:WORD|WD)?|PRIVATE_KEY|SECRET|TOKEN)(_|$)/iu;
  const blockedNames = new Set(["NODE_OPTIONS", "NODE_PATH", "NODE_V8_COVERAGE"]);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => {
      return (
        !key.startsWith("COMMONS_") &&
        !blockedNames.has(key.toUpperCase()) &&
        !sensitiveName.test(key)
      );
    }),
  );
  return {
    ...inherited,
    COMMONS_HOME: home,
    HOME: root,
    USERPROFILE: root,
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_STATE_HOME: join(root, "xdg-state"),
  };
}

function invoke(runtime: "python" | "typescript", path: string[]): ProcessResult {
  const root = mkdtempSync(join(tmpdir(), `commons-parser-${runtime}-`));
  temporaryDirectories.push(root);
  const home = join(root, "home");
  const executable = runtime === "python" ? String(pythonCli) : process.execPath;
  const args = runtime === "python" ? path : [typescriptCli, ...path];
  const result = spawnSync(executable, args, {
    cwd: root,
    encoding: "utf8",
    env: isolatedEnvironment(root, home),
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
    wroteState: existsSync(home),
  };
}

function parserMessage(stderr: string): string {
  const line = stderr.trimEnd().split("\n").at(-1) ?? "";
  return line.replace(/^commons(?: [^:]+)?: error: /u, "");
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

const processDescribe = pythonCli ? describe : describe.skip;

processDescribe("Python and TypeScript parser failure contracts", () => {
  beforeAll(() => {
    const result = invoke("python", ["version", "--json"]);
    const expectedVersion = commandManifest.source.distribution.split("==")[1];
    expect(result).toMatchObject({exitCode: 0, stderr: "", wroteState: false});
    expect(JSON.parse(result.stdout)).toEqual({version: expectedVersion});
  });

  it("matches root parser failures without initializing state", () => {
    for (const argv of [
      ["--__commons_contract_invalid__"],
      ["--__commons_contract_invalid__", "version"],
    ]) {
      const python = invoke("python", argv);
      const typescript = invoke("typescript", argv);

      expect({
        exitCode: typescript.exitCode,
        stdout: typescript.stdout,
        parserMessage: parserMessage(typescript.stderr),
        wroteState: typescript.wroteState,
      }).toEqual({
        exitCode: python.exitCode,
        stdout: python.stdout,
        parserMessage: parserMessage(python.stderr),
        wroteState: python.wroteState,
      });
    }
    expect(parserMessage(invoke("typescript", ["--__commons_contract_invalid__"]).stderr)).toBe(
      "the following arguments are required: cmd",
    );
  });

  it("matches root option-terminator command selection", () => {
    for (const {argv, expectedMessage} of [
      {argv: ["--"], expectedMessage: "the following arguments are required: cmd"},
      {argv: ["--", "version"], expectedMessage: ""},
      {
        argv: ["--", "does-not-exist"],
        expectedMessage: "argument cmd: invalid choice: 'does-not-exist'",
      },
    ]) {
      const python = invoke("python", argv);
      const typescript = invoke("typescript", argv);

      expect({
        exitCode: typescript.exitCode,
        parserMessage: parserMessage(typescript.stderr),
        wroteState: typescript.wroteState,
      }).toEqual({
        exitCode: python.exitCode,
        parserMessage: parserMessage(python.stderr),
        wroteState: python.wroteState,
      });
      if (expectedMessage === "") {
        expect(parserMessage(typescript.stderr)).toBe("");
        for (const result of [python, typescript]) {
          const payload = JSON.parse(result.stdout) as {version?: unknown};
          expect(Object.keys(payload)).toEqual(["version"]);
          expect(typeof payload.version).toBe("string");
        }
      } else {
        expect(parserMessage(typescript.stderr)).toContain(expectedMessage);
        expect(typescript.stdout).toBe(python.stdout);
      }
    }
  });

  it("rejects a safe unknown option before state initialization for every frozen leaf", () => {
    const mismatches: Array<Record<string, unknown>> = [];
    for (const row of commandManifest.rows) {
      const argv = [...row.path, "--__commons_contract_invalid__"];
      const python = invoke("python", argv);
      const typescript = invoke("typescript", argv);
      const expected = {
        exitCode: python.exitCode,
        stdout: python.stdout,
        parserMessage: parserMessage(python.stderr),
        wroteState: python.wroteState,
      };
      const actual = {
        exitCode: typescript.exitCode,
        stdout: typescript.stdout,
        parserMessage: parserMessage(typescript.stderr),
        wroteState: typescript.wroteState,
      };
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        mismatches.push({path: row.path.join(" "), expected, actual});
      }
    }
    expect(mismatches).toEqual([]);
  }, 180_000);

  it("normalizes Python argument order, long-option abbreviations, and short-option rejection", () => {
    for (const argv of [
      ["remote", "add", "--url", "http://example.invalid", "demo", "--json"],
      ["lease", "release", "lease_missing", "--fencing-ep", "1", "--json"],
      ["audit", "task", "--limit", "1", "task_missing", "--json"],
      ["remote", "add", "-x", "--url", "http://example.invalid", "--json"],
    ]) {
      const python = invoke("python", argv);
      const typescript = invoke("typescript", argv);
      expect({
        exitCode: typescript.exitCode,
        stdout: typescript.stdout,
        parserMessage: parserMessage(typescript.stderr),
        wroteState: typescript.wroteState,
      }).toEqual({
        exitCode: python.exitCode,
        stdout: python.stdout,
        parserMessage: parserMessage(python.stderr),
        wroteState: python.wroteState,
      });
    }
  });
});
