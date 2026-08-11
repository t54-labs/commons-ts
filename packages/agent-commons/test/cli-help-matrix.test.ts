import {existsSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {
  effectiveCommandRows,
  effectiveCommandSpellings,
} from "../src/cli/help.js";

interface InvocationResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-help-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function invoke(root: string, ...argv: string[]): Promise<InvocationResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
  };
  const exitCode = await runCli(argv, {
    cwd: root,
    environment: {COMMONS_HOME: join(root, "home")},
    io,
  });
  return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("manifest-driven CLI help", () => {
  it("renders side-effect-free help for every canonical leaf and alias", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const rows = effectiveCommandRows();
    const spellings = effectiveCommandSpellings();

    expect(rows).toHaveLength(104);
    expect(spellings).toHaveLength(105);
    for (const spelling of spellings) {
      const label = spelling.path.join(" ");
      const usageLabel = spelling.canonicalPath.join(" ");
      for (const argv of [
        [...spelling.path, "--help"],
        ["--json", ...spelling.path, "--help"],
        [...spelling.path, "--help", "--json"],
      ]) {
        const result = await invoke(root, ...argv);
        expect(result.exitCode, label).toBe(0);
        expect(result.stderr, label).toBe("");
        expect(result.stdout, label).toMatch(/^usage: commons /u);
        expect(result.stdout, label).toContain(`usage: commons ${usageLabel}`);
        for (const argument of spelling.row.arguments.slice(1)) {
          const token = argument.flags[0] ?? argument.dest;
          expect(result.stdout, `${label} ${token}`).toContain(token);
        }
      }
    }
    expect(existsSync(home)).toBe(false);
  });

  it("renders leaf help after positional and option arguments without opening state", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");

    for (const {argv, usage} of [
      {argv: ["task", "show", "task_example", "--help"], usage: "task show"},
      {
        argv: ["task", "update", "task_example", "--status", "active", "--help"],
        usage: "task update",
      },
      {
        argv: ["remote", "msg", "get", "msg_example", "--agent", "agent_example", "--help"],
        usage: "remote msg get",
      },
    ]) {
      const result = await invoke(root, ...argv);
      expect(result.exitCode, argv.join(" ")).toBe(0);
      expect(result.stderr, argv.join(" ")).toBe("");
      expect(result.stdout, argv.join(" ")).toContain(`usage: commons ${usage}`);
      expect(result.stdout, argv.join(" ")).toContain(`${usage} [-h]`);
    }
    expect(existsSync(home)).toBe(false);
  });

  it("validates recognized options encountered before help", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    for (const {argv, error} of [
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
      const result = await invoke(root, ...argv);
      expect(result.exitCode, argv.join(" ")).toBe(2);
      expect(result.stdout, argv.join(" ")).toBe("");
      expect(result.stderr, argv.join(" ")).toContain(error);
    }

    const unknown = await invoke(root, "task", "show", "task_example", "--unknown", "--help");
    expect(unknown.exitCode).toBe(0);
    expect(unknown.stderr).toBe("");
    expect(unknown.stdout).toContain("usage: commons task show [-h]");

    for (const argv of [
      ["task", "update", "task_example", "--summary", "-1", "--help"],
      ["task", "update", "task_example", "--summary-f", "file.txt", "--help"],
      ["status", "--interval", "-1.5", "--help"],
      ["run", "--res", "path:test", "--help"],
    ]) {
      const negative = await invoke(root, ...argv);
      expect(negative.exitCode, argv.join(" ")).toBe(0);
      expect(negative.stderr, argv.join(" ")).toBe("");
    }
    expect(existsSync(home)).toBe(false);
  });

  it("renders every group and root help context for both help spellings", async () => {
    const root = makeTemporaryDirectory();
    const contexts = new Map<string, string[]>();
    for (const spelling of effectiveCommandSpellings()) {
      for (let length = 1; length < spelling.path.length; length += 1) {
        const path = spelling.path.slice(0, length);
        contexts.set(path.join(" "), path);
      }
    }

    for (const wrapper of [
      (path: string[]) => [...path, "--help"],
      (path: string[]) => [...path, "-h"],
      (path: string[]) => ["--json", ...path, "--help"],
      (path: string[]) => [...path, "--help", "--json"],
    ]) {
      const rootHelp = await invoke(root, ...wrapper([]));
      expect(rootHelp).toMatchObject({exitCode: 0, stderr: ""});
      expect(rootHelp.stdout).toContain("usage: commons");
      for (const [label, path] of contexts) {
        const argv = wrapper(path);
        const result = await invoke(root, ...argv);
        expect(result.exitCode, argv.join(" ")).toBe(0);
        expect(result.stderr, argv.join(" ")).toBe("");
        expect(result.stdout, argv.join(" ")).toContain(`usage: commons ${label}`);
      }
    }
    expect(existsSync(join(root, "home"))).toBe(false);
  });

  it("does not intercept help passed to a remainder command", async () => {
    const root = makeTemporaryDirectory();
    const result = await invoke(root, "run", "echo", "--help");

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("the following arguments are required: --resource");
    expect(existsSync(join(root, "home"))).toBe(false);
  });

  it("does not hide invalid command paths behind a trailing help flag", async () => {
    const root = makeTemporaryDirectory();

    const directTopLevel = await invoke(root, "does-not-exist");
    expect(directTopLevel.exitCode).toBe(2);
    expect(directTopLevel.stdout).toBe("");
    expect(directTopLevel.stderr).toContain("argument cmd: invalid choice");

    const topLevel = await invoke(root, "does-not-exist", "--help");
    expect(topLevel.exitCode).toBe(2);
    expect(topLevel.stdout).toBe("");
    expect(topLevel.stderr).toContain("argument cmd: invalid choice");

    const nested = await invoke(root, "agent", "does-not-exist", "--help");
    expect(nested.exitCode).toBe(2);
    expect(nested.stdout).toBe("");
    expect(nested.stderr).toContain("argument agent_cmd: invalid choice");

    const statefulNested = await invoke(root, "task", "does-not-exist", "--help");
    expect(statefulNested.exitCode).toBe(2);
    expect(statefulNested.stdout).toBe("");
    expect(statefulNested.stderr).toContain("argument task_cmd: invalid choice");
    expect(existsSync(join(root, "home"))).toBe(false);
  });
});
