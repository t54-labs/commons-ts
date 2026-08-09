import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import {basename, dirname, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {extract as extractTar} from "tar";
import {defaultRepositoryRoot, repositoryPath} from "./repository.ts";
import {sha256File} from "./check-release.ts";

const frozenArchive = "compatibility/oracle/agent-commons-0.4.0-88fafd.tar.gz";
const frozenArchiveSha256 = "3efdc3261b3e862ba1774f13202cd77aa63eb0cad65576fbda5e54c4ac5d8ae2";
const frozenPackageSha256 = "528bec3f7a108d8c32677e2b2dacdb8c970ac919b687a0d81758037dc142b9cd";

export interface PythonOracleInstallOptions {
  archive: string;
  expectedArchiveSha256: string;
  expectedPackageSha256: string;
  expectedVersion: string;
  githubEnvironment?: string;
  python: string;
  repositoryRoot: string;
  target: string;
}

export interface PythonOracleInstallResult {
  archive_sha256: string;
  cli: string;
  interpreter: string;
  package_file_count: number;
  package_sha256: string;
  python_version: string;
  source: string;
  target: string;
  version: string;
}

interface ProcessResult {
  stderr: string;
  stdout: string;
}

function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE", "PATH", "SYSTEMROOT", "TMPDIR", "TZ"]) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  environment["HOME"] = home;
  environment["PIP_DISABLE_PIP_VERSION_CHECK"] = "1";
  environment["PIP_NO_INPUT"] = "1";
  environment["PYTHONDONTWRITEBYTECODE"] = "1";
  environment["USERPROFILE"] = home;
  return environment;
}

function run(
  command: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  cwd: string,
  timeout = 180_000,
): ProcessResult {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: environment,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
    timeout,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`oracle child command failed (${String(result.status)}): ${basename(command)}`);
  }
  return {stderr: result.stderr, stdout: result.stdout};
}

function codepointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function digestPythonPackage(root: string): {fileCount: number; sha256: string} {
  const normalizedRoot = realpathSync(resolve(root));
  const files: Array<{absolute: string; path: string}> = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Python oracle package contains a symlink");
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.isFile()) throw new Error("Python oracle package contains an unsupported entry");
      if (!entry.name.endsWith(".py")) continue;
      files.push({
        absolute,
        path: relative(normalizedRoot, absolute).split(sep).join("/"),
      });
    }
  };
  visit(normalizedRoot);
  files.sort((left, right) => codepointCompare(left.path, right.path));
  const digest = createHash("sha256");
  for (const file of files) {
    digest.update(file.path);
    digest.update("\0");
    digest.update(readFileSync(file.absolute));
    digest.update("\0");
  }
  return {fileCount: files.length, sha256: digest.digest("hex")};
}

function pythonPackageRoot(target: string): string {
  const candidates: string[] = [];
  const unixLibrary = join(target, "lib");
  if (existsSync(unixLibrary)) {
    for (const entry of readdirSync(unixLibrary, {withFileTypes: true})) {
      if (!entry.isDirectory() || !/^python\d+\.\d+$/u.test(entry.name)) continue;
      const candidate = join(unixLibrary, entry.name, "site-packages", "commons");
      if (existsSync(candidate) && lstatSync(candidate).isDirectory()) candidates.push(candidate);
    }
  }
  const windowsCandidate = join(target, "Lib", "site-packages", "commons");
  if (existsSync(windowsCandidate) && lstatSync(windowsCandidate).isDirectory()) {
    candidates.push(windowsCandidate);
  }
  if (candidates.length !== 1) throw new Error("installed Python oracle package root is ambiguous");
  const candidate = candidates[0];
  if (!candidate) throw new Error("installed Python oracle package root is missing");
  return candidate;
}

function executablePaths(target: string): {cli: string; interpreter: string} {
  const windows = process.platform === "win32";
  const directory = join(target, windows ? "Scripts" : "bin");
  return {
    cli: join(directory, windows ? "commons.exe" : "commons"),
    interpreter: join(directory, windows ? "python.exe" : "python"),
  };
}

function appendGithubEnvironment(path: string, result: PythonOracleInstallResult): void {
  const values = {
    COMMONS_PYTHON_CLI: result.cli,
    COMMONS_PYTHON_BIN: result.interpreter,
    COMMONS_PYTHON_SOURCE: result.source,
  };
  const lines: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (/\r|\n/u.test(value)) throw new Error("oracle environment path contains a newline");
    lines.push(`${name}=${value}`);
  }
  appendFileSync(path, `${lines.join("\n")}\n`, {encoding: "utf8", mode: 0o600});
}

function extractOracleSource(archive: string, target: string): string {
  const sourceContainer = join(target, "source");
  mkdirSync(sourceContainer, {mode: 0o700});
  extractTar({
    cwd: sourceContainer,
    file: archive,
    filter: (path, entry): boolean => {
      const parts = path.split("/");
      if (
        path.includes("\\") ||
        path.includes("\0") ||
        parts[0] !== "commons-python-oracle" ||
        parts.some((part) => part === ".." || part === ".")
      ) {
        throw new Error("Python oracle archive contains an unsafe path");
      }
      const type = "type" in entry ? entry.type : null;
      if (type !== "File" && type !== "OldFile" && type !== "Directory") {
        throw new Error("Python oracle archive contains an unsupported entry");
      }
      return true;
    },
    noMtime: true,
    preservePaths: false,
    strict: true,
    sync: true,
  });
  const source = join(sourceContainer, "commons-python-oracle");
  if (!existsSync(join(source, "pyproject.toml"))) {
    throw new Error("Python oracle archive omitted pyproject.toml");
  }
  return realpathSync(source);
}

export function installPythonOracle(options: PythonOracleInstallOptions): PythonOracleInstallResult {
  const repositoryRoot = realpathSync(resolve(options.repositoryRoot));
  const archive = realpathSync(resolve(options.archive));
  const target = resolve(options.target);
  const parent = dirname(target);
  mkdirSync(parent, {recursive: true, mode: 0o700});
  const realParent = realpathSync(parent);
  const realTarget = join(realParent, basename(target));
  const relation = relative(repositoryRoot, realTarget);
  if (relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`))) {
    throw new Error("Python oracle target must remain outside the repository");
  }
  if (existsSync(realTarget)) throw new Error("Python oracle target already exists");
  if (!lstatSync(archive).isFile()) throw new Error("Python oracle archive must be a regular file");
  const archiveSha256 = sha256File(archive);
  if (archiveSha256 !== options.expectedArchiveSha256) {
    throw new Error("Python oracle archive digest mismatch");
  }

  const home = join(realParent, `${basename(realTarget)}-bootstrap-home`);
  if (existsSync(home)) throw new Error("Python oracle bootstrap home already exists");
  mkdirSync(home, {mode: 0o700});
  const environment = isolatedEnvironment(home);
  try {
    const versionProcess = run(options.python, ["--version"], environment, realParent, 30_000);
    const pythonVersion = `${versionProcess.stdout}\n${versionProcess.stderr}`.trim();
    if (!/^Python 3\.11\.\d+$/u.test(pythonVersion)) {
      throw new Error("Python oracle bootstrap requires Python 3.11");
    }
    run(options.python, ["-m", "venv", realTarget], environment, realParent);
    const executables = executablePaths(realTarget);
    const source = extractOracleSource(archive, realTarget);
    const sourceDigest = digestPythonPackage(join(source, "commons"));
    if (sourceDigest.sha256 !== options.expectedPackageSha256) {
      throw new Error("Python oracle source digest mismatch");
    }
    run(
      executables.interpreter,
      ["-m", "pip", "install", "--disable-pip-version-check", "--no-deps", archive],
      environment,
      realParent,
    );
    if (!existsSync(executables.cli) || !lstatSync(executables.cli).isFile()) {
      throw new Error("Python oracle installation omitted the CLI executable");
    }
    if (!existsSync(executables.interpreter) || !statSync(executables.interpreter).isFile()) {
      throw new Error("Python oracle installation omitted the interpreter executable");
    }
    chmodSync(executables.cli, lstatSync(executables.cli).mode | 0o500);
    const observedVersion = run(executables.cli, ["version", "--json"], environment, realParent);
    if (observedVersion.stderr) throw new Error("Python oracle version command wrote stderr");
    const version = JSON.parse(observedVersion.stdout) as unknown;
    if (
      typeof version !== "object" ||
      version === null ||
      Array.isArray(version) ||
      (version as Record<string, unknown>)["version"] !== options.expectedVersion
    ) {
      throw new Error("Python oracle version mismatch");
    }
    const packageDigest = digestPythonPackage(pythonPackageRoot(realTarget));
    if (packageDigest.sha256 !== options.expectedPackageSha256) {
      throw new Error("installed Python oracle package digest mismatch");
    }
    const result: PythonOracleInstallResult = {
      archive_sha256: archiveSha256,
      cli: executables.cli,
      interpreter: executables.interpreter,
      package_file_count: packageDigest.fileCount,
      package_sha256: packageDigest.sha256,
      python_version: pythonVersion,
      source,
      target: realpathSync(realTarget),
      version: options.expectedVersion,
    };
    if (options.githubEnvironment) appendGithubEnvironment(options.githubEnvironment, result);
    return result;
  } catch (error) {
    rmSync(realTarget, {force: true, recursive: true});
    throw error;
  } finally {
    rmSync(home, {force: true, recursive: true});
  }
}

function main(): void {
  const {values} = parseArgs({
    options: {
      archive: {type: "string"},
      "github-env": {type: "string"},
      help: {type: "boolean", short: "h", default: false},
      json: {type: "boolean", default: false},
      python: {type: "string"},
      root: {type: "string"},
      target: {type: "string"},
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(
      "usage: install-python-oracle --python <python3.11> --target <outside-repository-path> [--github-env <path>] [--json]\n",
    );
    return;
  }
  if (!values.python || !values.target) throw new Error("--python and --target are required");
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const result = installPythonOracle({
    archive: resolve(values.archive ?? repositoryPath(root, frozenArchive)),
    expectedArchiveSha256: frozenArchiveSha256,
    expectedPackageSha256: frozenPackageSha256,
    expectedVersion: "0.4.0",
    ...(values["github-env"] ? {githubEnvironment: values["github-env"]} : {}),
    python: values.python,
    repositoryRoot: root,
    target: values.target,
  });
  if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(`Installed verified Python oracle ${result.version}.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
