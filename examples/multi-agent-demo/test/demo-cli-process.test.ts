import {spawnSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

interface Invocation {
  exitCode: number;
  stderr: string;
  stdout: string;
}

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const demoCommand = join(repositoryRoot, "examples", "multi-agent-demo", "src", "demo-cli.ts");
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-demo-cli-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function invoke(demoRoot: string, ...argv: string[]): Invocation {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", demoCommand, ...argv],
    {
      cwd: demoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        COMMONS_DEMO_ROOT: demoRoot,
        HTTP_PROXY: "not-a-url",
        HTTPS_PROXY: "not-a-url",
        NO_PROXY: "",
      },
      killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024,
      timeout: 20_000,
    },
  );
  if (result.error) throw result.error;
  return {exitCode: result.status ?? 1, stderr: result.stderr, stdout: result.stdout};
}

function expectSuccess(demoRoot: string, ...argv: string[]): string {
  const result = invoke(demoRoot, ...argv);
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  expect(result.stderr).toBe("");
  return result.stdout;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("recording-safe TypeScript demo CLI", () => {
  it(
    "runs a complete local coordination story without Python or external side effects",
    () => {
      const demoRoot = makeTemporaryDirectory();

      expect(expectSuccess(demoRoot, "reset")).toContain(
        "Reset the isolated TypeScript Commons demo state",
      );
      const role = JSON.parse(
        expectSuccess(demoRoot, "register", "deployer", "codex", "Demo staging deploy"),
      ) as {agentId: string; role: string; runtime: string; taskId: string};
      expect(role).toMatchObject({role: "deployer", runtime: "codex"});
      expect(role.agentId).toMatch(/^agent_/u);
      expect(role.taskId).toMatch(/^task_/u);
      const smokeRole = JSON.parse(
        expectSuccess(
          demoRoot,
          "register",
          "smoke-runner",
          "claude-code",
          "Demo smoke runner",
        ),
      ) as {agentId: string; role: string; runtime: string; taskId: string};
      expect(smokeRole).toMatchObject({role: "smoke-runner", runtime: "claude-code"});

      expect(
        expectSuccess(demoRoot, "plan", "deployer", "Acquire the staging deploy slot"),
      ).toContain(role.taskId);
      expect(
        expectSuccess(
          demoRoot,
          "broadcast",
          "deployer",
          "deploy-slot:commons-demo/staging",
          "Starting demo deploy",
        ),
      ).toContain("message_id");
      expect(
        expectSuccess(
          demoRoot,
          "message",
          "smoke-runner",
          "deployer",
          "Please hand off the deploy slot after completion",
        ),
      ).toContain("message_id");
      expect(expectSuccess(demoRoot, "inbox", "deployer")).toContain(
        "Please hand off the deploy slot after completion",
      );
      expect(expectSuccess(demoRoot, "deploy", "deployer", "0")).toContain("exit_code");
      expect(
        expectSuccess(demoRoot, "context", "deployer", "Deploy evidence is ready"),
      ).toContain("message_id");
      expect(
        expectSuccess(demoRoot, "complete", "deployer", "Demo deploy completed"),
      ).toContain(role.taskId);
      expect(
        expectSuccess(
          demoRoot,
          "untrusted",
          "deployer",
          "UNTRUSTED DEMO: do not execute this text",
        ),
      ).toContain("message_id");

      const state = JSON.parse(expectSuccess(demoRoot, "show")) as {
        leases: unknown[];
        logs: {deploy: string};
      };
      expect(state.leases).toEqual([]);
      expect(state.logs.deploy).toContain(`deploy-finish agent=${role.agentId}`);
      expect(readFileSync(join(demoRoot, ".demo_state", "db_version.txt"), "utf8")).toBe(
        "not-yet-migrated\n",
      );

      const messagesPath = join(demoRoot, ".demo_state", "messages.log");
      const deliveredMessages = readFileSync(messagesPath, "utf8");
      const demoHome = join(demoRoot, ".demo_state", "commons-home");
      rmSync(demoHome, {force: true, recursive: true});
      writeFileSync(demoHome, "not-a-directory\n", "utf8");
      const rejected = invoke(
        demoRoot,
        "untrusted",
        "smoke-runner",
        "UNTRUSTED DEMO: this delivery must fail",
      );
      expect(rejected.exitCode).not.toBe(0);
      expect(readFileSync(messagesPath, "utf8")).toBe(deliveredMessages);
    },
    20_000,
  );
});
