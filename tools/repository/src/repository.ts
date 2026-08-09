import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {lstatSync, readFileSync, readlinkSync, readdirSync} from "node:fs";
import {relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";

const ignoredDirectories = new Set([
  ".git",
  ".artifacts",
  ".demo_state",
  "coverage",
  "dist",
  "node_modules",
  "playwright-report",
  "test-results",
]);

export function defaultRepositoryRoot(): string {
  return resolve(fileURLToPath(new URL("../../..", import.meta.url)));
}

export function repositoryPath(root: string, path: string): string {
  const absolute = resolve(root, path);
  const relation = relative(root, absolute);
  if (relation === ".." || relation.startsWith(`..${sep}`)) {
    throw new Error(`path escapes repository: ${path}`);
  }
  return absolute;
}

export function relativeRepositoryPath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

export function walkWorktree(root: string, predicate: (path: string) => boolean): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
      const path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && predicate(path)) files.push(path);
    }
  };
  visit(resolve(root));
  return files.sort();
}

export function git(
  root: string,
  argv: readonly string[],
  options: {
    allowedExitCodes?: readonly number[];
    input?: string;
    maxBuffer?: number;
    redactError?: boolean;
    timeoutMs?: number;
  } = {},
): Buffer {
  const result = spawnSync("git", argv, {
    cwd: root,
    encoding: null,
    input: options.input,
    killSignal: "SIGKILL",
    maxBuffer: options.maxBuffer ?? 128 * 1024 * 1024,
    timeout: options.timeoutMs ?? 30_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowedExitCodes?.includes(result.status ?? -1)) {
    if (options.redactError) {
      throw new Error(`git command failed (${String(result.status)})`);
    }
    throw new Error(
      `git ${argv.join(" ")} failed (${String(result.status)}): ${result.stderr.toString("utf8").trim()}`,
    );
  }
  return result.stdout;
}

export function gitWorktreeFiles(root: string): string[] {
  return git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort();
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function readWorktreeEntry(path: string): Buffer {
  const status = lstatSync(path);
  if (status.isFile()) return readFileSync(path);
  if (status.isSymbolicLink()) return Buffer.from(readlinkSync(path), "utf8");
  throw new Error(`unsupported worktree entry: ${path}`);
}
