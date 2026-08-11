import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {dirname, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {
  assertCandidateUnchanged,
  installCandidateRuntime,
  prepareReportOutput,
  readLastJsonObject,
  scrubM12Environment,
  sha256File,
  validateLifecycleProducer,
  validateReleaseCandidate,
  writeReport,
} from "./m7-evidence.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npmExecPath = process.env.npm_execpath;
const pythonCli = process.env.COMMONS_PYTHON_CLI;
const pythonBin = process.env.COMMONS_PYTHON_BIN;
const pythonSource = process.env.COMMONS_PYTHON_SOURCE;
const requestedReportPath = process.env.COMMONS_M7_REPORT_FILE;
const requestedCandidateTarball = process.env.COMMONS_RELEASE_CANDIDATE_TARBALL;
const structuredEvidenceRequested = requestedReportPath !== undefined;

assert.ok(npmExecPath, "npm_execpath is required");
assert.ok(pythonCli, "COMMONS_PYTHON_CLI must point to the frozen Python oracle");
assert.ok(pythonBin, "COMMONS_PYTHON_BIN must point to the frozen Python interpreter");
assert.ok(pythonSource, "COMMONS_PYTHON_SOURCE must point to the frozen Python source");

function command(args, environment, timeout = 30_000) {
  const result = spawnSync(process.execPath, args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: environment,
    maxBuffer: 16 * 1024 * 1024,
    timeout,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function git(args) {
  const result = spawnSync("git", args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function sourceIdentity() {
  assert.equal(
    git(["status", "--porcelain=v1", "--untracked-files=all"]),
    "",
    "M12 M7 evidence requires a clean committed worktree",
  );
  return {
    commit: git(["rev-parse", "HEAD"]),
    tree: git(["rev-parse", "HEAD^{tree}"]),
    lockfile_sha256: sha256File(resolve(repositoryRoot, "package-lock.json")),
  };
}

function runInherited(label, args, environment, timeoutMs) {
  process.stdout.write(`\n[M7] ${label}\n`);
  const result = spawnSync(process.execPath, [npmExecPath, ...args], {
    cwd: repositoryRoot,
    env: environment,
    stdio: "inherit",
    timeout: timeoutMs,
  });
  if (result.error) throw new Error(`${label} failed to execute`, {cause: result.error});
  if (result.status !== 0) {
    if (!structuredEvidenceRequested) process.exit(result.status ?? 1);
    throw new Error(`${label} failed with exit code ${String(result.status)}`);
  }
}

function runCaptured(label, args, environment, timeoutMs) {
  process.stdout.write(`\n[M7] ${label}\n`);
  const result = spawnSync(process.execPath, [npmExecPath, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: environment,
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw new Error(`${label} failed to execute`, {cause: result.error});
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${String(result.status)}`);
  return result.stdout;
}

const ordinaryEnvironment = scrubM12Environment(process.env);
const sourceEnvironment = {...ordinaryEnvironment};
delete sourceEnvironment.COMMONS_PYTHON_CLI;
delete sourceEnvironment.COMMONS_PYTHON_BIN;
delete sourceEnvironment.COMMONS_PYTHON_SOURCE;

let structuredEvidence;
if (structuredEvidenceRequested) {
  assert.ok(
    requestedCandidateTarball,
    "COMMONS_RELEASE_CANDIDATE_TARBALL is required for M12 M7 evidence",
  );
  const report = prepareReportOutput(repositoryRoot, requestedReportPath);
  assert.equal(process.version, "v24.14.0", "M12 M7 evidence requires Node v24.14.0");
  assert.equal(process.platform, "darwin", "M12 M7 evidence requires macOS");
  assert.equal(process.arch, "arm64", "M12 M7 evidence requires macOS arm64");
  const npmVersion = command([npmExecPath, "--version"], ordinaryEnvironment);
  assert.equal(npmVersion, "11.19.0", "M12 M7 evidence requires npm 11.19.0");
  const packageJson = JSON.parse(
    readFileSync(resolve(repositoryRoot, "packages/agent-commons/package.json"), "utf8"),
  );
  const packageName = `${packageJson.name}@${packageJson.version}`;
  const source = sourceIdentity();
  const candidate = validateReleaseCandidate({
    expectedPackage: packageName,
    expectedSource: source,
    repositoryRoot,
    tarballPath: requestedCandidateTarball,
  });
  const baseline = JSON.parse(
    readFileSync(resolve(repositoryRoot, "compatibility/source-baseline.json"), "utf8"),
  );
  const oracle = baseline.oracle;
  assert.equal(typeof oracle?.artifact, "string", "source baseline omits the oracle artifact");
  assert.equal(typeof oracle?.sha256, "string", "source baseline omits the oracle digest");
  assert.equal(
    sha256File(resolve(repositoryRoot, oracle.artifact)),
    oracle.sha256,
    "frozen Python oracle digest differs from the source baseline",
  );
  structuredEvidence = {
    candidate,
    distribution: baseline.distribution,
    npmVersion,
    oracle,
    packageName,
    report,
    source,
  };
}

const gateResults = [];
function passedGate(id, commandText) {
  gateResults.push({id, command: commandText, passed: true});
}

runInherited("TypeScript source gate", ["run", "check"], sourceEnvironment, 15 * 60_000);
passedGate("typescript-source", "npm run check");

let candidateRuntime;
let lifecycleProducer;
try {
  if (structuredEvidence) {
    candidateRuntime = installCandidateRuntime({
      candidate: structuredEvidence.candidate,
      npmExecPath,
      repositoryRoot,
    });
  }
  const compatibilityEnvironment = candidateRuntime
    ? {...ordinaryEnvironment, ...candidateRuntime.environment}
    : ordinaryEnvironment;

  runInherited(
    "Frozen Python CLI manifest",
    ["run", "test:compat:cli-manifest", "--workspace", "agent-commons"],
    compatibilityEnvironment,
    2 * 60_000,
  );
  if (candidateRuntime) {
    candidateRuntime.validateProof("frozen Python CLI manifest");
    candidateRuntime.resetProof();
  }
  passedGate(
    "frozen-python-cli-manifest",
    "npm run test:compat:cli-manifest --workspace agent-commons",
  );
  runInherited(
    "Frozen Python compatibility matrix",
    ["run", "test:compat:python", "--workspace", "agent-commons"],
    compatibilityEnvironment,
    12 * 60_000,
  );
  if (candidateRuntime) {
    candidateRuntime.validateProof("frozen Python compatibility matrix");
  }
  passedGate(
    "frozen-python-compatibility-matrix",
    "npm run test:compat:python --workspace agent-commons",
  );

  const lifecycleEnvironment = structuredEvidence
    ? {
        ...ordinaryEnvironment,
        COMMONS_RELEASE_CANDIDATE_TARBALL: structuredEvidence.candidate.path,
      }
    : ordinaryEnvironment;
  if (structuredEvidence) assertCandidateUnchanged(structuredEvidence.candidate);
  if (structuredEvidence) {
    const lifecycleOutput = runCaptured(
      "Exact npm package lifecycle",
      ["run", "test:package:install", "--workspace", "agent-commons"],
      lifecycleEnvironment,
      8 * 60_000,
    );
    assertCandidateUnchanged(structuredEvidence.candidate);
    lifecycleProducer = validateLifecycleProducer(
      readLastJsonObject(lifecycleOutput, "package lifecycle producer"),
      structuredEvidence.candidate,
    );
  } else {
    runInherited(
      "Exact npm package lifecycle",
      ["run", "test:package:install", "--workspace", "agent-commons"],
      lifecycleEnvironment,
      8 * 60_000,
    );
  }
  passedGate(
    "exact-npm-package-lifecycle",
    "npm run test:package:install --workspace agent-commons",
  );

  if (structuredEvidence) {
    assert.ok(lifecycleProducer, "structured M7 omitted package lifecycle evidence");
    const {candidate, distribution, npmVersion, oracle, packageName, report, source} = structuredEvidence;
    candidateRuntime?.assertUnchanged();
    assertCandidateUnchanged(candidate);
    assert.deepEqual(
      sourceIdentity(),
      source,
      "source identity changed while producing M12 M7 evidence",
    );
    candidateRuntime?.remove();
    candidateRuntime = undefined;
    writeReport(report, {
      schema_version: 1,
      ok: true,
      package: packageName,
      tarball_sha256: candidate.digest,
      source,
      candidate_runtime: {
        installed: true,
        package: packageName,
        tarball_sha256: candidate.digest,
      },
      package_lifecycle: lifecycleProducer,
      toolchain: {
        platform: process.platform,
        architecture: process.arch,
        node: process.version,
        npm: npmVersion,
      },
      oracle: {
        package: `${distribution.name}@${distribution.version}`,
        source_commit: oracle.sourceCommit,
        artifact: oracle.artifact,
        sha256: oracle.sha256,
      },
      gates: gateResults,
    });
    process.stdout.write("\n[M7] Candidate-bound evidence report written.\n");
  }
} finally {
  candidateRuntime?.remove();
}
