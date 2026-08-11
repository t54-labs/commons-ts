import {mkdtempSync, readFileSync} from "node:fs";
import {mkdir, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {runCli} from "../src/cli/index.js";

interface GoldenCase {
  name: string;
  argv: string[];
  exitCode: number;
  stdout?: string;
  stdoutJson?: Record<string, unknown>;
  stderr?: string;
  stderrSemantic?: {
    startsWith: string;
    includes: string[];
  };
}

interface BootstrapFixture {
  cases: GoldenCase[];
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const repositoryRoot = resolve(packageRoot, "../..");
const fixture = JSON.parse(
  readFileSync(join(repositoryRoot, "compatibility/fixtures/cli/bootstrap.json"), "utf8"),
) as BootstrapFixture;
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function replaceFixtureTokens(values: string[], home: string, workspace: string): string[] {
  return values.map((value) =>
    value.replaceAll("<COMMONS_HOME>", home).replaceAll("<WORKSPACE>", workspace),
  );
}

function normalizeOutput(value: unknown, home: string, workspace: string): unknown {
  if (typeof value === "string") {
    return value
      .replaceAll(`/private${workspace}`, "<WORKSPACE>")
      .replaceAll(home, "<COMMONS_HOME>")
      .replaceAll(workspace, "<WORKSPACE>");
  }
  if (Array.isArray(value)) return value.map((item) => normalizeOutput(item, home, workspace));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeOutput(item, home, workspace)]),
    );
  }
  return value;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, {force: true, recursive: true})),
  );
});

describe("CLI bootstrap interface", () => {
  it("supports suffix --json through the public CLI interface", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runCli(["version", "--json"], {
      io: {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      },
    });

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.join(""))).toEqual({version: "0.5.0-alpha.2"});
    expect(stderr).toEqual([]);
  });

  it("maps Commons failures to stable agent-readable JSON", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(
      ["scope", "enroll", "--mode", "remote", "--json"],
      {
        io: {
          stdout: (value) => stdout.push(value),
          stderr: (value) => stderr.push(value),
        },
      },
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout.join(""))).toEqual({
      error: "remote Commons scope requires --remote and --project",
      error_code: "commons_error",
      error_source: "commons-cli",
    });
    expect(stderr).toEqual([]);
  });

  it("keeps parser failures on stderr with exit code 2", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["user", "set"], {
      io: {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      },
    });

    expect(exitCode).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr.join("")).toContain("the following arguments are required: --name");
  });
});

describe("compiled commons process", () => {
  it("matches the frozen bootstrap command behavior from an isolated home", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    await mkdir(workspace, {recursive: true});
    const cli = join(packageRoot, "dist", "cli", "commons.js");

    for (const testCase of fixture.cases) {
      const argv = replaceFixtureTokens(testCase.argv, home, workspace);
      const result = spawnSync(process.execPath, [cli, ...argv], {
        encoding: "utf8",
        env: {...process.env, COMMONS_HOME: home},
      });

      expect(result.status, testCase.name).toBe(testCase.exitCode);
      if (testCase.stdoutJson) {
        const actual = normalizeOutput(JSON.parse(result.stdout), home, workspace);
        const expected =
          testCase.name.startsWith("version-")
            ? {version: "0.5.0-alpha.2"}
            : testCase.stdoutJson;
        expect(actual, testCase.name).toEqual(expected);
      } else {
        expect(result.stdout, testCase.name).toBe(testCase.stdout ?? "");
      }
      if (testCase.stderrSemantic) {
        const normalized = result.stderr.replaceAll(/\s+/g, " ").trim();
        expect(normalized, testCase.name).toMatch(
          new RegExp(`^${testCase.stderrSemantic.startsWith.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
        );
        for (const expectedFragment of testCase.stderrSemantic.includes) {
          expect(normalized, testCase.name).toContain(expectedFragment);
        }
      } else {
        expect(result.stderr, testCase.name).toBe(testCase.stderr ?? "");
      }
    }
  }, 15_000);
});
