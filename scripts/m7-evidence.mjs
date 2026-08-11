import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash, randomBytes} from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  readlinkSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {tmpdir} from "node:os";
import {extract as extractTar} from "tar";

export const m12EnvironmentNames = [
  "COMMONS_M7_CANDIDATE_ATTESTATION",
  "COMMONS_M7_CANDIDATE_PACKAGE",
  "COMMONS_M7_CANDIDATE_PROOF",
  "COMMONS_M7_CANDIDATE_RUNTIME",
  "COMMONS_M7_CANDIDATE_SHA256",
  "COMMONS_M7_REPORT_FILE",
  "COMMONS_M7_TYPESCRIPT_PACKAGE_ROOT",
  "COMMONS_RELEASE_CANDIDATE_TARBALL",
];

export function scrubM12Environment(source) {
  const scrubbed = {...source};
  for (const name of m12EnvironmentNames) delete scrubbed[name];
  return scrubbed;
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function regularFile(path, label, allowEmpty = false) {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  assert.ok(
    !metadata.isSymbolicLink() && metadata.isFile() && (allowEmpty || metadata.size > 0),
    `${label} must be a ${allowEmpty ? "regular" : "non-empty regular"} file`,
  );
  return {metadata, path: realpathSync(absolute)};
}

function assertExactKeys(value, keys, label) {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), `${label} has unexpected fields`);
}

function retainedFileIdentity(file) {
  return {
    bytes: file.metadata.size,
    device: file.metadata.dev,
    digest: sha256File(file.path),
    inode: file.metadata.ino,
    path: file.path,
  };
}

function assertRetainedFileUnchanged(file, label) {
  const current = regularFile(file.path, label);
  assert.equal(current.path, file.path, `${label} path changed during M7`);
  assert.equal(current.metadata.dev, file.device, `${label} device changed during M7`);
  assert.equal(current.metadata.ino, file.inode, `${label} inode changed during M7`);
  assert.equal(current.metadata.size, file.bytes, `${label} size changed during M7`);
  assert.equal(sha256File(current.path), file.digest, `${label} digest changed during M7`);
}

function assertExternalPath(repositoryRoot, path, label) {
  if (repositoryRoot === undefined) return;
  const fromRepository = relative(realpathSync(repositoryRoot), path);
  assert.ok(
    fromRepository.startsWith(`..${sep}`) || fromRepository === ".." || isAbsolute(fromRepository),
    `${label} must be outside the source repository`,
  );
}

export function validateReleaseCandidate({
  expectedPackage,
  expectedSource,
  repositoryRoot,
  tarballPath,
}) {
  assert.ok(tarballPath, "COMMONS_RELEASE_CANDIDATE_TARBALL is required for M12 M7 evidence");
  assert.ok(isAbsolute(tarballPath), "COMMONS_RELEASE_CANDIDATE_TARBALL must be absolute");
  const tarball = regularFile(tarballPath, "M7 release candidate tarball");
  const directory = dirname(tarball.path);
  assertExternalPath(repositoryRoot, directory, "M7 release candidate directory");
  const manifestFile = regularFile(join(directory, "RELEASE-CANDIDATE.json"), "candidate manifest");
  const checksumFile = regularFile(join(directory, "SHA256SUMS"), "candidate checksum manifest");
  const manifest = JSON.parse(readFileSync(manifestFile.path, "utf8"));
  const digest = sha256File(tarball.path);
  assertExactKeys(manifest, ["package", "schema_version", "source", "tarball"], "candidate manifest");
  assertExactKeys(manifest.source, ["commit", "lockfile_sha256", "tree"], "candidate source");
  assertExactKeys(manifest.tarball, ["bytes", "name", "sha256"], "candidate tarball");
  assert.equal(manifest.schema_version, 1, "candidate manifest schema is unsupported");
  assert.equal(manifest.package, expectedPackage, "candidate package differs from source package");
  assert.equal(manifest.tarball?.name, basename(tarball.path), "candidate manifest names another tarball");
  assert.equal(manifest.tarball?.sha256, digest, "candidate manifest digest differs from tarball");
  assert.equal(manifest.tarball?.bytes, tarball.metadata.size, "candidate manifest size differs from tarball");
  if (expectedSource !== undefined) {
    assert.deepEqual(manifest.source, expectedSource, "candidate source identity differs from the worktree");
  }
  assert.equal(
    readFileSync(checksumFile.path, "utf8"),
    `${digest}  ${basename(tarball.path)}\n`,
    "candidate checksum manifest differs from tarball",
  );
  return {
    artifacts: {
      checksum: retainedFileIdentity(checksumFile),
      manifest: retainedFileIdentity(manifestFile),
    },
    bytes: tarball.metadata.size,
    device: tarball.metadata.dev,
    digest,
    inode: tarball.metadata.ino,
    manifest,
    package: expectedPackage,
    path: tarball.path,
  };
}

export function assertCandidateUnchanged(candidate) {
  assertRetainedFileUnchanged(candidate, "release candidate tarball");
  assertRetainedFileUnchanged(candidate.artifacts.manifest, "release candidate manifest");
  assertRetainedFileUnchanged(candidate.artifacts.checksum, "release candidate checksum manifest");
}

export function prepareReportOutput(repositoryRoot, requestedPath) {
  assert.ok(requestedPath, "COMMONS_M7_REPORT_FILE must name an external report file");
  assert.ok(isAbsolute(requestedPath), "COMMONS_M7_REPORT_FILE must be absolute");
  const requested = resolve(requestedPath);
  const parentPath = dirname(requested);
  const parentMetadata = lstatSync(parentPath);
  assert.ok(
    !parentMetadata.isSymbolicLink() && parentMetadata.isDirectory(),
    "M7 report parent must be a real directory",
  );
  const parent = realpathSync(parentPath);
  const output = join(parent, basename(requested));
  const fromRepository = relative(realpathSync(repositoryRoot), output);
  assert.ok(
    fromRepository.startsWith(`..${sep}`) || fromRepository === ".." || isAbsolute(fromRepository),
    "M7 report must be written outside the source repository",
  );
  assert.equal(existsSync(output), false, "M7 report output already exists");
  return {output, parent, parentDevice: parentMetadata.dev, parentInode: parentMetadata.ino};
}

export function writeReport(reservation, report) {
  const currentParent = lstatSync(reservation.parent);
  assert.equal(currentParent.dev, reservation.parentDevice, "M7 report parent changed during the gate");
  assert.equal(currentParent.ino, reservation.parentInode, "M7 report parent changed during the gate");
  assert.equal(existsSync(reservation.output), false, "M7 report output appeared during the gate");
  const temporary = join(
    reservation.parent,
    `.${basename(reservation.output)}.tmp-${String(process.pid)}-${randomBytes(8).toString("hex")}`,
  );
  let descriptor;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    writeFileSync(descriptor, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    linkSync(temporary, reservation.output);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

export function readLastJsonObject(output, label) {
  for (const line of output.trimEnd().split("\n").reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // npm can emit unrelated non-report JSON before the final producer line.
    }
  }
  throw new Error(`${label} omitted its JSON producer report`);
}

export function validateLifecycleProducer(report, candidate) {
  assert.equal(report.ok, true, "package lifecycle producer did not pass");
  assert.equal(report.package, candidate.package, "package lifecycle producer used another package");
  assert.equal(
    report.retained_release_candidate,
    true,
    "package lifecycle producer repacked source instead of using the retained candidate",
  );
  assert.equal(
    report.tarball_sha256,
    candidate.digest,
    "package lifecycle producer used another tarball",
  );
  return {
    retained_release_candidate: true,
    tarball_sha256: candidate.digest,
  };
}

const isolatedEnvironmentNames = new Set([
  "CI",
  "COLORTERM",
  "COMSPEC",
  "FORCE_COLOR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NO_COLOR",
  "PATHEXT",
  "SHELL",
  "SYSTEMROOT",
  "SystemRoot",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "TZ",
  "WINDIR",
]);

export function isolatedNpmEnvironment(source) {
  return Object.fromEntries(
    Object.entries(source).filter(([name]) =>
      isolatedEnvironmentNames.has(name) || name.startsWith("LC_"),
    ),
  );
}

function minimalExecutablePath() {
  const systemPaths = process.platform === "win32" ? [] : ["/usr/bin", "/bin"];
  return [dirname(process.execPath), ...systemPaths].join(delimiter);
}

function packageTreeEntries(root) {
  const canonicalRoot = realpathSync(root);
  const entries = [];
  const visit = (directory, prefix = "") => {
    for (const entry of readdirSync(directory, {withFileTypes: true})
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(directory, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        visit(path, relativePath);
      } else if (entry.isFile()) {
        entries.push({path: relativePath, sha256: sha256File(path)});
      } else if (entry.isSymbolicLink()) {
        entries.push({path: relativePath, symlink: readlinkSync(path)});
      } else {
        throw new Error(`candidate package contains unsupported entry: ${relativePath}`);
      }
    }
  };
  visit(canonicalRoot);
  return entries;
}

export function packageTreeSha256(root) {
  return createHash("sha256").update(JSON.stringify(packageTreeEntries(root))).digest("hex");
}

function assertProofFileIdentity(proof) {
  const current = regularFile(proof.path, "candidate runtime proof", true);
  assert.equal(current.path, proof.path, "candidate runtime proof path changed");
  assert.equal(current.metadata.dev, proof.device, "candidate runtime proof device changed");
  assert.equal(current.metadata.ino, proof.inode, "candidate runtime proof inode changed");
}

function appendRuntimeProof(path, report) {
  const descriptor = openSync(
    path,
    constants.O_APPEND | constants.O_NOFOLLOW | constants.O_WRONLY,
  );
  try {
    writeFileSync(descriptor, `${JSON.stringify(report)}\n`, "utf8");
  } finally {
    closeSync(descriptor);
  }
}

export function installCandidateRuntime({
  candidate,
  npmExecPath,
  repositoryRoot,
  sourceEnvironment = process.env,
}) {
  assertCandidateUnchanged(candidate);
  const root = mkdtempSync(join(tmpdir(), "commons-m7-candidate-runtime-"));
  const home = join(root, "home");
  const cache = join(root, "npm-cache");
  const userConfig = join(root, "empty-user-npmrc");
  const globalConfig = join(root, "empty-global-npmrc");
  const extracted = join(root, "candidate-contents");
  mkdirSync(home);
  mkdirSync(extracted);
  writeFileSync(userConfig, "", {mode: 0o600});
  writeFileSync(globalConfig, "", {mode: 0o600});
  try {
    extractTar({
      cwd: extracted,
      file: candidate.path,
      preservePaths: false,
      strict: true,
      sync: true,
    });
  } catch (error) {
    rmSync(root, {force: true, recursive: true});
    throw new Error("candidate runtime tarball extraction failed", {cause: error});
  }
  let expectedPackageEntries;
  let expectedPackageTree;
  try {
    expectedPackageEntries = packageTreeEntries(join(extracted, "package"));
    expectedPackageTree = createHash("sha256")
      .update(JSON.stringify(expectedPackageEntries))
      .digest("hex");
  } catch (error) {
    rmSync(root, {force: true, recursive: true});
    throw error;
  }
  rmSync(extracted, {force: true, recursive: true});
  const result = spawnSync(
    process.execPath,
    [
      npmExecPath,
      "install",
      "--prefix",
      root,
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--omit=dev",
      "--package-lock=false",
      candidate.path,
    ],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...isolatedNpmEnvironment(sourceEnvironment),
        HOME: home,
        PATH: minimalExecutablePath(),
        USERPROFILE: home,
        npm_config_cache: cache,
        npm_config_globalconfig: globalConfig,
        npm_config_userconfig: userConfig,
      },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 4 * 60_000,
    },
  );
  if (result.error) {
    rmSync(root, {force: true, recursive: true});
    throw result.error;
  }
  if (result.status !== 0) {
    rmSync(root, {force: true, recursive: true});
    throw new Error(`candidate runtime installation failed\n${result.stdout}\n${result.stderr}`);
  }
  assertCandidateUnchanged(candidate);
  try {
    const packageRoot = realpathSync(join(root, "node_modules", "agent-commons"));
    const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    assert.equal(`${packageJson.name}@${packageJson.version}`, candidate.package);
    assert.deepEqual(
      packageTreeEntries(packageRoot),
      expectedPackageEntries,
      "installed candidate package tree differs from the retained tarball",
    );
    const proofPath = join(root, "CANDIDATE-RUNTIME-PROOF.jsonl");
    writeFileSync(proofPath, "", {mode: 0o600});
    const proofFile = regularFile(proofPath, "candidate runtime proof", true);
    const proof = {
      device: proofFile.metadata.dev,
      inode: proofFile.metadata.ino,
      path: proofFile.path,
    };
    const attestationPath = join(root, "CANDIDATE-RUNTIME.json");
    writeFileSync(attestationPath, `${JSON.stringify({
      schema_version: 1,
      package: candidate.package,
      tarball_sha256: candidate.digest,
      package_tree_sha256: expectedPackageTree,
      package_root: packageRoot,
      proof_path: proof.path,
    }, null, 2)}\n`, {mode: 0o600});
    const expectedProof = {
      schema_version: 1,
      package: candidate.package,
      tarball_sha256: candidate.digest,
      package_tree_sha256: expectedPackageTree,
    };
    const assertRuntimeUnchanged = () => {
      assert.equal(
        packageTreeSha256(packageRoot),
        expectedPackageTree,
        "installed candidate package tree changed during M7",
      );
    };
    return {
      assertUnchanged: assertRuntimeUnchanged,
      environment: {
        COMMONS_M7_CANDIDATE_ATTESTATION: attestationPath,
        COMMONS_M7_CANDIDATE_PACKAGE: candidate.package,
        COMMONS_M7_CANDIDATE_PROOF: proof.path,
        COMMONS_M7_CANDIDATE_RUNTIME: "1",
        COMMONS_M7_CANDIDATE_SHA256: candidate.digest,
        COMMONS_M7_TYPESCRIPT_PACKAGE_ROOT: packageRoot,
      },
      packageRoot,
      resetProof: () => {
        assertProofFileIdentity(proof);
        writeFileSync(proof.path, "", {encoding: "utf8", flag: "w"});
      },
      validateProof: (label) => {
        assertProofFileIdentity(proof);
        const lines = readFileSync(proof.path, "utf8").trim().split("\n").filter(Boolean);
        assert.ok(lines.length > 0, `${label} did not prove use of the candidate runtime`);
        for (const line of lines) {
          assert.deepEqual(
            JSON.parse(line),
            expectedProof,
            `${label} reported another candidate runtime`,
          );
        }
        assertRuntimeUnchanged();
        return {observations: lines.length, ...expectedProof};
      },
      remove: () => rmSync(root, {force: true, recursive: true}),
    };
  } catch (error) {
    rmSync(root, {force: true, recursive: true});
    throw error;
  }
}

export function resolveCandidateRuntimeEnvironment(environment, sourcePackageRoot) {
  const injectionNames = m12EnvironmentNames.filter((name) =>
    name.startsWith("COMMONS_M7_CANDIDATE_") || name === "COMMONS_M7_TYPESCRIPT_PACKAGE_ROOT",
  );
  const candidateMode = environment.COMMONS_M7_CANDIDATE_RUNTIME === "1";
  if (!candidateMode && injectionNames.some((name) => environment[name] !== undefined)) {
    throw new Error("incomplete candidate-bound M7 runtime injection");
  }
  if (!candidateMode) {
    return {
      candidate: false,
      commandManifest: regularFile(
        join(sourcePackageRoot, "src", "cli", "command-manifest.json"),
        "source command manifest",
      ).path,
      packageRoot: sourcePackageRoot,
      typescriptCli: join(sourcePackageRoot, "dist", "cli", "commons.js"),
    };
  }
  const required = (name) => {
    const value = environment[name];
    if (!value) throw new Error(`${name} is required for candidate-bound M7`);
    return value;
  };
  const expectedPackage = required("COMMONS_M7_CANDIDATE_PACKAGE");
  const expectedDigest = required("COMMONS_M7_CANDIDATE_SHA256");
  assert.match(expectedDigest, /^[a-f0-9]{64}$/u, "candidate runtime digest is invalid");
  const packageRoot = realpathSync(required("COMMONS_M7_TYPESCRIPT_PACKAGE_ROOT"));
  const proof = regularFile(
    required("COMMONS_M7_CANDIDATE_PROOF"),
    "candidate runtime proof",
    true,
  );
  const fromSource = relative(sourcePackageRoot, packageRoot);
  assert.ok(
    fromSource.startsWith(`..${sep}`) || fromSource === ".." || isAbsolute(fromSource),
    "candidate-bound M7 runtime must be installed outside the source package",
  );
  const attestation = JSON.parse(
    readFileSync(
      regularFile(
        required("COMMONS_M7_CANDIDATE_ATTESTATION"),
        "candidate runtime attestation",
      ).path,
      "utf8",
    ),
  );
  assert.deepEqual(attestation, {
    schema_version: 1,
    package: expectedPackage,
    tarball_sha256: expectedDigest,
    package_tree_sha256: attestation.package_tree_sha256,
    package_root: packageRoot,
    proof_path: proof.path,
  }, "candidate runtime attestation differs from the injected identity");
  assert.match(
    attestation.package_tree_sha256,
    /^[a-f0-9]{64}$/u,
    "candidate runtime package tree digest is invalid",
  );
  const packageJson = JSON.parse(
    readFileSync(regularFile(join(packageRoot, "package.json"), "candidate package.json").path, "utf8"),
  );
  assert.equal(
    `${packageJson.name}@${packageJson.version}`,
    expectedPackage,
    "installed candidate runtime has the wrong package identity",
  );
  assert.equal(
    packageTreeSha256(packageRoot),
    attestation.package_tree_sha256,
    "installed candidate package tree differs from its attestation",
  );
  appendRuntimeProof(proof.path, {
    schema_version: 1,
    package: expectedPackage,
    tarball_sha256: expectedDigest,
    package_tree_sha256: attestation.package_tree_sha256,
  });
  return {
    candidate: true,
    commandManifest: regularFile(
      join(packageRoot, "dist", "cli", "command-manifest.json"),
      "candidate command manifest",
    ).path,
    packageRoot,
    typescriptCli: regularFile(
      join(packageRoot, "dist", "cli", "commons.js"),
      "candidate TypeScript CLI",
    ).path,
  };
}
