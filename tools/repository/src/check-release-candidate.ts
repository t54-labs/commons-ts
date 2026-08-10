import {spawnSync} from "node:child_process";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {
  defaultRepositoryRoot,
  git,
  gitWorktreeFiles,
  repositoryPath,
} from "./repository.ts";
import {
  inspectNpmTarball,
  sha256File,
  validateReleaseSource,
  type ReleaseFailure,
} from "./check-release.ts";

interface PackManifest {
  filename: string;
  name: string;
  version: string;
}

export interface CandidateSourceIdentity {
  commit: string;
  lockfile_sha256: string;
  tree: string;
}

export interface CandidateReleaseIdentity {
  tag: string;
  tag_object_sha: string;
}

export function captureCandidateSourceIdentity(root: string): CandidateSourceIdentity {
  const status = git(root, ["status", "--porcelain=v1", "--untracked-files=all"])
    .toString("utf8")
    .trim();
  if (status) throw new Error("release candidate source worktree must be clean and committed");
  const commit = git(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]).toString("utf8").trim();
  if (!/^[a-f0-9]{40,64}$/u.test(commit) || !/^[a-f0-9]{40,64}$/u.test(tree)) {
    throw new Error("release candidate source has invalid Git identity");
  }
  const lockfile = repositoryPath(root, "package-lock.json");
  if (!existsSync(lockfile) || !lstatSync(lockfile).isFile() || lstatSync(lockfile).isSymbolicLink()) {
    throw new Error("release candidate source requires a regular package-lock.json");
  }
  return {commit, lockfile_sha256: sha256File(lockfile), tree};
}

export function captureCandidateReleaseIdentity(
  root: string,
  tag: string,
): CandidateReleaseIdentity {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(tag)) {
    throw new Error("release tag must use stable vMAJOR.MINOR.PATCH syntax");
  }
  const tagObjectSha = git(root, ["rev-parse", `refs/tags/${tag}`])
    .toString("utf8")
    .trim();
  const tagType = git(root, ["cat-file", "-t", tagObjectSha])
    .toString("utf8")
    .trim();
  if (!/^[a-f0-9]{40,64}$/u.test(tagObjectSha) || tagType !== "tag") {
    throw new Error("release candidate requires an annotated tag object");
  }
  return {tag, tag_object_sha: tagObjectSha};
}

export function createIsolatedBuildEnvironment(home: string): NodeJS.ProcessEnv {
  mkdirSync(home, {recursive: true});
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ["CI", "COLORTERM", "FORCE_COLOR", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR", "TERM", "TZ"]) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  const userNpmrc = join(home, "empty-user.npmrc");
  const globalNpmrc = join(home, "empty-global.npmrc");
  writeFileSync(userNpmrc, "", {mode: 0o600});
  writeFileSync(globalNpmrc, "", {mode: 0o600});
  const temporaryDirectory = join(home, "tmp");
  mkdirSync(temporaryDirectory);
  environment["HOME"] = home;
  environment["PATH"] = [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
  environment["TMPDIR"] = temporaryDirectory;
  environment["USERPROFILE"] = home;
  environment["npm_config_audit"] = "false";
  environment["npm_config_cache"] = join(home, "npm-cache");
  environment["npm_config_fund"] = "false";
  environment["npm_config_globalconfig"] = globalNpmrc;
  environment["npm_config_ignore_scripts"] = "true";
  environment["npm_config_userconfig"] = userNpmrc;
  return environment;
}

function copyWorkspace(sourceRoot: string, destinationRoot: string): void {
  mkdirSync(destinationRoot, {recursive: true});
  for (const path of gitWorktreeFiles(sourceRoot)) {
    const source = repositoryPath(sourceRoot, path);
    const status = lstatSync(source);
    if (!status.isFile()) throw new Error("release candidate source contains a non-file entry");
    const destination = repositoryPath(destinationRoot, path);
    mkdirSync(dirname(destination), {recursive: true});
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
    chmodSync(destination, status.mode & 0o777);
  }
  symlinkSync(join(sourceRoot, "node_modules"), join(destinationRoot, "node_modules"), "junction");
}

function prepareOutputDirectory(root: string, requested: string | undefined): string | undefined {
  if (!requested) return undefined;
  const outputDirectory = resolve(requested);
  mkdirSync(outputDirectory, {recursive: true});
  const outputStatus = lstatSync(outputDirectory);
  if (outputStatus.isSymbolicLink() || !outputStatus.isDirectory()) {
    throw new Error("release output directory must be a real directory");
  }
  const realOutputDirectory = realpathSync(outputDirectory);
  const relation = relative(realpathSync(root), realOutputDirectory);
  if (relation === "" || (!isAbsolute(relation) && !relation.startsWith(`..${sep}`) && relation !== "..")) {
    throw new Error("release output directory must remain outside the source repository");
  }
  return realOutputDirectory;
}

function runNpm(
  root: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): string {
  const npmExecPath = process.env["npm_execpath"];
  if (!npmExecPath) throw new Error("release candidate gate must run through the pinned npm CLI");
  const result = spawnSync(process.execPath, [npmExecPath, ...args], {
    cwd: root,
    encoding: "utf8",
    env: environment,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm release candidate command failed (${String(result.status)})`);
  return result.stdout;
}

function parsePackManifest(output: string): PackManifest {
  const values = JSON.parse(output) as unknown;
  if (!Array.isArray(values) || values.length !== 1) throw new Error("npm pack returned an invalid manifest");
  const manifest = values[0] as Partial<PackManifest>;
  if (
    typeof manifest.filename !== "string" ||
    typeof manifest.name !== "string" ||
    typeof manifest.version !== "string"
  ) {
    throw new Error("npm pack manifest omitted package identity");
  }
  return manifest as PackManifest;
}

function printFailures(failures: readonly ReleaseFailure[]): void {
  for (const failure of failures) {
    process.stderr.write(`ERROR: ${JSON.stringify(failure.path)}: ${failure.code}\n`);
  }
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      json: {type: "boolean", default: false},
      "output-dir": {type: "string"},
      root: {type: "string"},
      tag: {type: "string"},
    },
    strict: true,
  });
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const outputDirectory = prepareOutputDirectory(root, values["output-dir"]);
  const temporaryRoot = mkdtempSync(join(tmpdir(), "commons-release-candidate-"));
  try {
    const source = validateReleaseSource(root, values.tag);
    if (source.failures.length > 0) {
      printFailures(source.failures);
      process.exitCode = 1;
      return;
    }
    const sourceIdentity = captureCandidateSourceIdentity(root);
    const releaseIdentity = values.tag
      ? captureCandidateReleaseIdentity(root, values.tag)
      : undefined;

    const buildRoots = [join(temporaryRoot, "build-a"), join(temporaryRoot, "build-b")];
    const packDirectories = [join(temporaryRoot, "pack-a"), join(temporaryRoot, "pack-b")];
    const manifests: PackManifest[] = [];
    for (const [index, buildRoot] of buildRoots.entries()) {
      copyWorkspace(root, buildRoot);
      const environment = createIsolatedBuildEnvironment(
        join(temporaryRoot, `home-${String(index)}`),
      );
      runNpm(buildRoot, ["run", "build", "--workspace", "agent-commons"], environment);
      const packageRoot = join(buildRoot, "packages", "agent-commons");
      chmodSync(join(packageRoot, "dist", "cli", "commons.js"), 0o755);
      chmodSync(join(packageRoot, "dist", "cli", "commonsd.js"), 0o755);
      const packDirectory = packDirectories[index];
      if (!packDirectory) throw new Error("release pack directory is missing");
      mkdirSync(packDirectory);
      manifests.push(
        parsePackManifest(
          runNpm(
            packageRoot,
            ["pack", "--json", "--ignore-scripts", "--pack-destination", packDirectory],
            environment,
          ),
        ),
      );
    }
    if (
      manifests.some(
        (manifest) => manifest.name !== source.name || manifest.version !== source.version,
      )
    ) {
      throw new Error("npm pack manifest identity differs from release source");
    }
    const tarballs = manifests.map((manifest, index) =>
      join(packDirectories[index] ?? temporaryRoot, manifest.filename),
    );
    const inspections = [];
    for (const tarball of tarballs) {
      inspections.push(await inspectNpmTarball(root, tarball, source, values.tag !== undefined));
    }
    const failures = inspections.flatMap((inspection) => inspection.failures);
    if (inspections[0]?.sha256 !== inspections[1]?.sha256) {
      failures.push({code: "tarball_not_reproducible", path: "npm-tarball"});
    }
    if (failures.length > 0) {
      printFailures(failures);
      process.exitCode = 1;
      return;
    }
    const exactTarball = tarballs[0];
    const exactInspection = inspections[0];
    if (!exactTarball || !exactInspection) throw new Error("release candidate tarball was not produced");
    let outputPath: string | undefined;
    if (outputDirectory) {
      outputPath = join(outputDirectory, basename(exactTarball));
      if (
        existsSync(outputPath) ||
        existsSync(join(outputDirectory, "SHA256SUMS")) ||
        existsSync(join(outputDirectory, "RELEASE-CANDIDATE.json"))
      ) {
        throw new Error("release output directory already contains candidate files");
      }
      copyFileSync(exactTarball, outputPath, constants.COPYFILE_EXCL);
      if (sha256File(outputPath) !== exactInspection.sha256 || statSync(outputPath).size < 1) {
        throw new Error("retained release candidate digest differs from the inspected tarball");
      }
      writeFileSync(
        join(outputDirectory, "SHA256SUMS"),
        `${exactInspection.sha256}  ${basename(outputPath)}\n`,
        {encoding: "utf8", flag: "wx", mode: 0o644},
      );
      writeFileSync(
        join(outputDirectory, "RELEASE-CANDIDATE.json"),
        `${JSON.stringify({
          schema_version: 1,
          package: `${source.name}@${source.version}`,
          ...(releaseIdentity ? {release: releaseIdentity} : {}),
          source: sourceIdentity,
          tarball: {
            bytes: statSync(outputPath).size,
            name: basename(outputPath),
            sha256: exactInspection.sha256,
          },
        }, null, 2)}\n`,
        {encoding: "utf8", flag: "wx", mode: 0o644},
      );
    }
    const result = {
      entry_count: exactInspection.entry_count,
      package: `${source.name}@${source.version}`,
      reproducible: true,
      sha256: exactInspection.sha256,
      source: sourceIdentity,
      source_map_count: exactInspection.source_map_count,
      tarball: outputPath ? resolve(outputPath) : basename(exactTarball),
      unpacked_bytes: exactInspection.unpacked_bytes,
    };
    if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      process.stdout.write(
        `Release candidate checks passed for ${result.package} (${result.sha256}).\n`,
      );
    }
  } finally {
    rmSync(temporaryRoot, {force: true, recursive: true});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
