import {createHash} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-local-artifact-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local artifact CLI", () => {
  it("attaches redacted evidence and rejects source or destination path escapes", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const outside = join(root, "outside");
    const environment = {COMMONS_HOME: home};
    mkdirSync(join(root, "nested"));
    mkdirSync(outside);
    writeFileSync(join(root, "safe.log"), "token=artifact-secret\nok=true\n", "utf8");
    writeFileSync(join(root, "binary.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x81]));
    symlinkSync(join(root, "safe.log"), join(root, "source-link.log"));

    async function invoke(...argv: string[]): Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      };
      const exitCode = await runCli(argv, {environment, cwd: root, io});
      return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
    }

    async function invokeJson<T = Record<string, unknown>>(...argv: string[]): Promise<T> {
      const result = await invoke(...argv, "--json");
      expect(result.exitCode, result.stderr || result.stdout).toBe(0);
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout) as T;
    }

    await invokeJson("user", "set", "--name", "Sergio");
    const task = await invokeJson("task", "create", "Archive deployment evidence");
    const taskId = String(task["task_id"]);
    const textArtifact = await invokeJson(
      "artifact",
      "attach",
      "--task",
      taskId,
      "--type",
      "secret-risk",
      "--path",
      "safe.log",
      "--visibility",
      "public",
    );
    const textArtifactId = String(textArtifact["artifact_id"]);
    const textStoredPath = String(textArtifact["stored_path"]);
    expect(textArtifact).toMatchObject({
      artifact_id: expect.stringMatching(/^artifact_[0-9a-f]{16}$/),
      redacted: true,
      visibility: "human-only",
      sha256: createHash("sha256")
        .update("token=[REDACTED]\nok=true\n")
        .digest("hex"),
    });
    expect(readFileSync(textStoredPath, "utf8")).toBe("token=[REDACTED]\nok=true\n");
    expect(statSync(textStoredPath).mode & 0o777).toBe(0o600);

    const binaryArtifact = await invokeJson(
      "artifact",
      "attach",
      "--type",
      "binary",
      "--path",
      "binary.bin",
    );
    expect(binaryArtifact).toMatchObject({redacted: false, visibility: "workspace"});
    expect(readFileSync(String(binaryArtifact["stored_path"]))).toEqual(
      Buffer.from([0xff, 0xfe, 0x00, 0x81]),
    );
    expect(await invokeJson("artifact", "show", textArtifactId)).toMatchObject({
      artifact_id: textArtifactId,
      task_id: taskId,
      artifact_type: "secret-risk",
      visibility: "human-only",
      source_path: realpathSync(join(root, "safe.log")),
      stored_path: textStoredPath,
      sha256: textArtifact["sha256"],
    });
    expect(await invokeJson<unknown[]>("artifact", "list", "--task", taskId)).toEqual([
      expect.objectContaining({artifact_id: textArtifactId}),
    ]);
    expect(await invokeJson<unknown[]>("artifact", "list")).toHaveLength(2);

    for (const [path, code] of [
      ["nested/../safe.log", "artifact_path_traversal"],
      ["source-link.log", "artifact_source_symlink"],
      ["missing.log", "artifact_source_not_file"],
      ["nested", "artifact_source_not_file"],
    ] as const) {
      const rejected = await invoke(
        "artifact",
        "attach",
        "--type",
        "log",
        "--path",
        path,
        "--json",
      );
      expect(rejected.exitCode).toBe(1);
      expect(JSON.parse(rejected.stdout)).toMatchObject({error_code: code});
    }
    const taskTraversal = await invoke(
      "artifact",
      "attach",
      "--task",
      "../escape",
      "--type",
      "log",
      "--path",
      "safe.log",
      "--json",
    );
    expect(taskTraversal.exitCode).toBe(1);
    expect(JSON.parse(taskTraversal.stdout)).toMatchObject({
      error_code: "artifact_task_scope_invalid",
    });

    const symlinkScope = join(home, "artifacts", "symlink-scope");
    symlinkSync(outside, symlinkScope);
    const destinationEscape = await invoke(
      "artifact",
      "attach",
      "--task",
      "symlink-scope",
      "--type",
      "log",
      "--path",
      "safe.log",
      "--json",
    );
    expect(destinationEscape.exitCode).toBe(1);
    expect(JSON.parse(destinationEscape.stdout)).toMatchObject({
      error_code: "artifact_destination_symlink",
    });
    expect(existsSync(outside)).toBe(true);
    expect(readdirSync(outside)).toEqual([]);

    const auditTypes = readFileSync(join(home, "board", "audit", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as {event_type: string}).event_type);
    expect(auditTypes.filter((eventType) => eventType === "artifact.attached")).toHaveLength(2);
  });
});
