import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const temporaryDirectories: string[] = [];

function temporaryHome(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `commons-human-${label}-`));
  temporaryDirectories.push(directory);
  return join(directory, "home");
}

function invoke(runtime: "python" | "typescript", home: string, argv: string[]) {
  const executable = runtime === "python" ? String(pythonCli) : process.execPath;
  const args = runtime === "python" ? argv : [typescriptCli, ...argv];
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    env: {...process.env, COMMONS_HOME: home},
  });
  if (result.error) throw result.error;
  return {exitCode: result.status, stdout: result.stdout, stderr: result.stderr};
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

const processDescribe = pythonCli ? describe : describe.skip;

processDescribe("Python and TypeScript human output", () => {
  it.each([
    ["status"],
    ["lease", "conflicts", "path:test"],
  ])("matches for commons %s", (...argv: string[]) => {
    const python = invoke("python", temporaryHome("python"), argv);
    const typescript = invoke("typescript", temporaryHome("typescript"), argv);

    expect(typescript).toEqual(python);
  });
});
