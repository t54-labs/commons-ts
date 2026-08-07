import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {commandManifest, type CliCommandManifestRow} from "../src/cli/manifest.js";

interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface HelpCase {
  path: string[];
  usagePath: string[];
  tokens: string[];
  argumentsBeforeHelp: string[];
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const temporaryDirectories: string[] = [];

function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const sensitiveName = /(^|_)(AUTH|COOKIE|CREDENTIALS?|PASS(?:WORD|WD)?|PRIVATE_KEY|SECRET|TOKEN)(_|$)/iu;
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => {
      return !key.startsWith("COMMONS_") && !sensitiveName.test(key);
    }),
  );
  return {
    ...inherited,
    COMMONS_HOME: join(home, "commons-home"),
    COMMONS_USER_NAME: "Manifest Tester",
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, "xdg-cache"),
    XDG_CONFIG_HOME: join(home, "xdg-config"),
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_STATE_HOME: join(home, "xdg-state"),
  };
}

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-help-process-"));
  temporaryDirectories.push(directory);
  return directory;
}

function invoke(
  runtime: "python" | "typescript",
  home: string,
  argv: readonly string[],
): ProcessResult {
  const executable = runtime === "python" ? String(pythonCli) : process.execPath;
  const args = runtime === "python" ? [...argv] : [typescriptCli, ...argv];
  const result = spawnSync(executable, args, {
    cwd: home,
    encoding: "utf8",
    env: isolatedEnvironment(home),
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  return {exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr};
}

function positionalExamples(row: CliCommandManifestRow): string[] {
  return row.arguments.flatMap((argument) => {
    if (argument.flags.length > 0 || argument.nargs === "REMAINDER") return [];
    const count = typeof argument.nargs === "number" ? argument.nargs : 1;
    return Array.from({length: count}, (_, index) => `${argument.dest}_${index + 1}`);
  });
}

function helpCases(): HelpCase[] {
  const cases: HelpCase[] = [{
    path: [],
    usagePath: [],
    tokens: ["--json"],
    argumentsBeforeHelp: [],
  }];
  const groups = new Map<string, {path: string[]; children: string[]}>();
  for (const row of commandManifest.rows) {
    const argumentTokens = row.arguments
      .slice(1)
      .map((argument) => argument.flags[0] ?? argument.dest);
    const argumentsBeforeHelp = positionalExamples(row);
    cases.push({
      path: [...row.path],
      usagePath: [...row.path],
      tokens: argumentTokens,
      argumentsBeforeHelp,
    });
    for (const alias of row.aliases) {
      cases.push({
        path: [...row.path.slice(0, -1), alias],
        usagePath: [...row.path],
        tokens: argumentTokens,
        argumentsBeforeHelp,
      });
    }
    for (let length = 1; length < row.path.length; length += 1) {
      const path = row.path.slice(0, length);
      const key = path.join("\0");
      const group = groups.get(key) ?? {path, children: []};
      const child = row.path[length];
      if (child !== undefined && !group.children.includes(child)) group.children.push(child);
      if (length + 1 === row.path.length) {
        for (const alias of row.aliases) {
          if (!group.children.includes(alias)) group.children.push(alias);
        }
      }
      groups.set(key, group);
    }
  }
  for (const group of groups.values()) {
    cases.push({
      path: group.path,
      usagePath: group.path,
      tokens: group.children,
      argumentsBeforeHelp: [],
    });
  }
  return cases;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

const processDescribe = pythonCli ? describe : describe.skip;

processDescribe("Python 0.4 and TypeScript CLI help compatibility", () => {
  it("renders every parser context without touching Commons state", () => {
    const cases = helpCases();
    expect(cases).toHaveLength(126);
    for (const item of cases) {
      for (const runtime of ["python", "typescript"] as const) {
        const home = makeTemporaryDirectory();
        const contextLabel = runtime + ": " + (item.path.join(" ") || "<root>");
        const invocations = [
          [...item.path, "--help"],
          [...item.path, "-h"],
          ...(item.argumentsBeforeHelp.length === 0
            ? []
            : [[...item.path, ...item.argumentsBeforeHelp, "--help"]]),
        ];
        for (const argv of invocations) {
          const result = invoke(runtime, home, argv);
          const label = runtime + ": " + argv.join(" ");
          expect(result.exitCode, label).toBe(0);
          expect(result.stderr, label).toBe("");
          const normalized = result.stdout.replaceAll(/\s+/gu, " ");
          expect(normalized, label).toContain("usage: commons");
          expect(normalized, label).toContain("[-h]");
          if (item.usagePath.length > 0) {
            expect(normalized, label).toContain(item.usagePath.join(" "));
          }
          for (const token of item.tokens) {
            expect(result.stdout, label + ": " + token).toContain(token);
          }
        }
        expect(existsSync(join(home, "commons-home")), contextLabel).toBe(false);
      }
    }
  }, 360_000);

  it("preserves pre-help validation order for recognized options", () => {
    for (const testCase of [
      {
        argv: ["task", "update", "task_example", "--status", "--help"],
        error: "argument --status: expected one argument",
      },
      {
        argv: ["install-skill", "--target", "invalid", "--help"],
        error: "argument --target: invalid choice: 'invalid'",
      },
      {
        argv: ["daemon", "logs", "--lines", "invalid", "--help"],
        error: "argument --lines: invalid int value: 'invalid'",
      },
      {
        argv: ["status", "--interval", "invalid", "--help"],
        error: "argument --interval: invalid float value: 'invalid'",
      },
      {
        argv: ["task", "update", "task_example", "--summary", "-x", "--help"],
        error: "argument --summary: expected one argument",
      },
      {
        argv: ["status", "--inter", "invalid", "--help"],
        error: "argument --interval: invalid float value: 'invalid'",
      },
      {
        argv: ["task", "update", "task_example", "--summ", "text", "--help"],
        error: "ambiguous option: --summ could match --summary, --summary-file",
      },
      {
        argv: ["status", "--wat=1", "--help"],
        error: "argument --watch: ignored explicit argument '1'",
      },
      {
        argv: ["run", "--re", "path:test", "--help"],
        error: "ambiguous option: --re could match --resource, --reason",
      },
    ]) {
      for (const runtime of ["python", "typescript"] as const) {
        const home = makeTemporaryDirectory();
        const result = invoke(runtime, home, testCase.argv);
        const label = `${runtime}: ${testCase.argv.join(" ")}`;
        expect(result.exitCode, label).toBe(2);
        expect(result.stdout, label).toBe("");
        expect(result.stderr, label).toContain(testCase.error);
        expect(existsSync(join(home, "commons-home")), label).toBe(false);
      }
    }

    for (const runtime of ["python", "typescript"] as const) {
      const home = makeTemporaryDirectory();
      const result = invoke(runtime, home, ["run", "--res", "path:test", "--help"]);
      expect(result.exitCode, runtime).toBe(0);
      expect(result.stderr, runtime).toBe("");
      expect(result.stdout, runtime).toContain("usage: commons run [-h]");
      expect(existsSync(join(home, "commons-home")), runtime).toBe(false);
    }
  });
});
