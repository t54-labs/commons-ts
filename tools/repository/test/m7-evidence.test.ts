import {
  execFileSync,
} from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {
  assertCandidateUnchanged,
  m12EnvironmentNames,
  installCandidateRuntime,
  isolatedNpmEnvironment,
  packageTreeSha256,
  prepareReportOutput,
  resolveCandidateRuntimeEnvironment,
  scrubM12Environment,
  sha256File,
  validateLifecycleProducer,
  validateReleaseCandidate,
  writeReport,
// @ts-expect-error The repository M7 harness is an intentionally untyped Node module.
} from "../../../scripts/m7-evidence.mjs";

const directories: string[] = [];
const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const source = {
  commit: "a".repeat(40),
  tree: "b".repeat(40),
  lockfile_sha256: "c".repeat(64),
};

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-m7-evidence-test-"));
  directories.push(root);
  return root;
}

function candidateFixture(root: string, options: {installable?: boolean} = {}): {
  directory: string;
  digest: string;
  package: string;
  path: string;
} {
  const directory = join(root, "candidate");
  mkdirSync(directory);
  const packageName = "agent-commons@0.5.0-alpha.3";
  const filename = "agent-commons-0.5.0-alpha.3.tgz";
  const path = join(directory, filename);
  if (options.installable) {
    const packageRoot = join(root, "fixture-package", "package");
    mkdirSync(join(packageRoot, "dist", "cli"), {recursive: true});
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
      name: "agent-commons",
      version: "0.5.0-alpha.3",
    }));
    writeFileSync(join(packageRoot, "dist", "cli", "commons.js"), "// candidate\n");
    writeFileSync(join(packageRoot, "dist", "cli", "command-manifest.json"), "{}\n");
    execFileSync(
      "tar",
      ["-czf", path, "-C", join(root, "fixture-package"), "package"],
      {env: {...process.env, COPYFILE_DISABLE: "1"}},
    );
  } else {
    writeFileSync(path, "retained candidate\n");
  }
  const digest = sha256File(path) as string;
  writeFileSync(join(directory, "RELEASE-CANDIDATE.json"), `${JSON.stringify({
    schema_version: 1,
    package: packageName,
    source,
    tarball: {bytes: readFileSync(path).length, name: filename, sha256: digest},
  }, null, 2)}\n`);
  writeFileSync(join(directory, "SHA256SUMS"), `${digest}  ${filename}\n`);
  return {directory, digest, package: packageName, path};
}

function validateFixture(fixture: ReturnType<typeof candidateFixture>) {
  return validateReleaseCandidate({
    expectedPackage: fixture.package,
    expectedSource: source,
    tarballPath: fixture.path,
  }) as {digest: string; package: string};
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("M7 candidate evidence helpers", () => {
  it("scrubs every M12-only value from the ordinary M7 environment", () => {
    const environment = Object.fromEntries([
      ...m12EnvironmentNames.map((name: string) => [name, "must-not-leak"]),
      ["COMMONS_PYTHON_CLI", "/oracle/commons"],
      ["ORDINARY", "retained"],
    ]);

    expect(scrubM12Environment(environment)).toEqual({
      COMMONS_PYTHON_CLI: "/oracle/commons",
      ORDINARY: "retained",
    });
  });

  it("validates the manifest, checksum, source identity, and tarball digest", () => {
    const valid = candidateFixture(temporaryRoot());
    expect(validateFixture(valid)).toMatchObject({digest: valid.digest, package: valid.package});

    const wrongManifest = candidateFixture(temporaryRoot());
    const manifestPath = join(wrongManifest.directory, "RELEASE-CANDIDATE.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    (manifest["source"] as Record<string, unknown>)["tree"] = "d".repeat(40);
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
    expect(() => validateFixture(wrongManifest)).toThrow("source identity differs");

    const wrongChecksum = candidateFixture(temporaryRoot());
    writeFileSync(join(wrongChecksum.directory, "SHA256SUMS"), `${"e".repeat(64)}  wrong.tgz\n`);
    expect(() => validateFixture(wrongChecksum)).toThrow("checksum manifest differs");

    const wrongDigest = candidateFixture(temporaryRoot());
    writeFileSync(wrongDigest.path, "source repack\n");
    expect(() => validateFixture(wrongDigest)).toThrow("manifest digest differs");

    const replacedMetadata = candidateFixture(temporaryRoot());
    const retained = validateReleaseCandidate({
      expectedPackage: replacedMetadata.package,
      expectedSource: source,
      tarballPath: replacedMetadata.path,
    });
    writeFileSync(
      join(replacedMetadata.directory, "RELEASE-CANDIDATE.json"),
      `${readFileSync(join(replacedMetadata.directory, "RELEASE-CANDIDATE.json"), "utf8")} `,
    );
    expect(() => assertCandidateUnchanged(retained)).toThrow(/manifest (size|digest) changed/u);
  });

  it("requires a retained candidate directory outside the source repository", () => {
    const root = temporaryRoot();
    const repository = join(root, "repository");
    mkdirSync(repository);
    const fixture = candidateFixture(repository);
    expect(() => validateReleaseCandidate({
      expectedPackage: fixture.package,
      expectedSource: source,
      repositoryRoot: repository,
      tarballPath: fixture.path,
    })).toThrow("outside the source repository");
  });

  it("reserves only new external report paths and publishes without overwrite", () => {
    const root = temporaryRoot();
    const repository = join(root, "repository");
    const reports = join(root, "reports");
    mkdirSync(repository);
    mkdirSync(reports);
    expect(() => prepareReportOutput(repository, join(repository, "m7.json")))
      .toThrow("outside the source repository");

    const output = join(reports, "m7.json");
    const reservation = prepareReportOutput(repository, output);
    writeReport(reservation, {ok: true});
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({ok: true});
    expect(() => writeReport(reservation, {ok: false})).toThrow(/appeared|exists/u);

    const linkedParent = join(root, "linked-reports");
    symlinkSync(reports, linkedParent, "dir");
    expect(() => prepareReportOutput(repository, join(linkedParent, "other.json")))
      .toThrow("parent must be a real directory");
  });

  it("accepts only a same-digest retained-candidate lifecycle producer", () => {
    const fixture = candidateFixture(temporaryRoot());
    const candidate = {digest: fixture.digest, package: fixture.package};
    expect(validateLifecycleProducer({
      ok: true,
      package: fixture.package,
      retained_release_candidate: true,
      tarball_sha256: fixture.digest,
    }, candidate)).toEqual({
      retained_release_candidate: true,
      tarball_sha256: fixture.digest,
    });
    expect(() => validateLifecycleProducer({
      ok: true,
      package: fixture.package,
      retained_release_candidate: false,
      tarball_sha256: fixture.digest,
    }, candidate)).toThrow("repacked source");
    expect(() => validateLifecycleProducer({
      ok: true,
      package: fixture.package,
      retained_release_candidate: true,
      tarball_sha256: "f".repeat(64),
    }, candidate)).toThrow("another tarball");
  });

  it("fails closed unless a complete external candidate runtime is attested", () => {
    const root = temporaryRoot();
    const sourceRoot = join(root, "source-package");
    const requestedPackageRoot = join(root, "installed", "node_modules", "agent-commons");
    mkdirSync(join(sourceRoot, "src", "cli"), {recursive: true});
    writeFileSync(join(sourceRoot, "src", "cli", "command-manifest.json"), "{}\n");
    expect(resolveCandidateRuntimeEnvironment({}, sourceRoot)).toMatchObject({candidate: false});
    expect(() => resolveCandidateRuntimeEnvironment({
      COMMONS_M7_CANDIDATE_PACKAGE: "agent-commons@0.5.0-alpha.3",
    }, sourceRoot)).toThrow("incomplete candidate-bound");

    mkdirSync(join(requestedPackageRoot, "dist", "cli"), {recursive: true});
    const packageRoot = realpathSync(requestedPackageRoot);
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
      name: "agent-commons",
      version: "0.5.0-alpha.3",
    }));
    writeFileSync(join(packageRoot, "dist", "cli", "commons.js"), "// candidate\n");
    writeFileSync(join(packageRoot, "dist", "cli", "command-manifest.json"), "{}\n");
    const digest = "d".repeat(64);
    const attestation = join(root, "installed", "CANDIDATE-RUNTIME.json");
    const proof = join(root, "installed", "CANDIDATE-RUNTIME-PROOF.jsonl");
    writeFileSync(proof, "");
    const packageTreeDigest = packageTreeSha256(packageRoot);
    const environment = {
      COMMONS_M7_CANDIDATE_ATTESTATION: attestation,
      COMMONS_M7_CANDIDATE_PACKAGE: "agent-commons@0.5.0-alpha.3",
      COMMONS_M7_CANDIDATE_PROOF: proof,
      COMMONS_M7_CANDIDATE_RUNTIME: "1",
      COMMONS_M7_CANDIDATE_SHA256: digest,
      COMMONS_M7_TYPESCRIPT_PACKAGE_ROOT: packageRoot,
    };
    writeFileSync(attestation, `${JSON.stringify({
      schema_version: 1,
      package: environment.COMMONS_M7_CANDIDATE_PACKAGE,
      tarball_sha256: digest,
      package_tree_sha256: packageTreeDigest,
      package_root: packageRoot,
      proof_path: realpathSync(proof),
    })}\n`);
    expect(resolveCandidateRuntimeEnvironment(environment, sourceRoot)).toMatchObject({
      candidate: true,
      packageRoot,
    });
    expect(readFileSync(proof, "utf8")).toContain(packageTreeDigest);
    writeFileSync(attestation, "{}\n");
    expect(() => resolveCandidateRuntimeEnvironment(environment, sourceRoot))
      .toThrow("attestation differs");
  });

  it("installs and attests the exact retained candidate path", () => {
    const root = temporaryRoot();
    const fixture = candidateFixture(root, {installable: true});
    const candidate = validateReleaseCandidate({
      expectedPackage: fixture.package,
      expectedSource: source,
      tarballPath: fixture.path,
    });
    const fakeNpm = join(root, "fake-npm.mjs");
    writeFileSync(fakeNpm, `
import {mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
const prefixIndex = process.argv.indexOf("--prefix");
const prefix = process.argv[prefixIndex + 1];
if (!prefix || process.argv.at(-1) !== ${JSON.stringify(candidate.path)}) process.exit(23);
if (!process.argv.includes("--ignore-scripts")) process.exit(24);
if (process.env.NODE_AUTH_TOKEN || process.env.COMMONS_RELAY_TOKEN) process.exit(25);
const packageRoot = join(prefix, "node_modules", "agent-commons");
mkdirSync(join(packageRoot, "dist", "cli"), {recursive: true});
writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
  name: "agent-commons",
  version: "0.5.0-alpha.3",
}));
writeFileSync(join(packageRoot, "dist", "cli", "commons.js"), "// candidate\\n");
writeFileSync(join(packageRoot, "dist", "cli", "command-manifest.json"), "{}\\n");
`);

    const runtime = installCandidateRuntime({
      candidate,
      npmExecPath: fakeNpm,
      repositoryRoot: root,
      sourceEnvironment: {
        LANG: "en_US.UTF-8",
        NODE_AUTH_TOKEN: "must-not-leak",
        COMMONS_RELAY_TOKEN: "must-not-leak",
      },
    });
    try {
      expect(runtime.environment).toMatchObject({
        COMMONS_M7_CANDIDATE_PACKAGE: fixture.package,
        COMMONS_M7_CANDIDATE_RUNTIME: "1",
        COMMONS_M7_CANDIDATE_SHA256: fixture.digest,
      });
      expect(resolveCandidateRuntimeEnvironment(runtime.environment, join(root, "source")))
        .toMatchObject({candidate: true, packageRoot: runtime.packageRoot});
      expect(runtime.validateProof("candidate runtime unit test")).toMatchObject({
        package: fixture.package,
        tarball_sha256: fixture.digest,
      });
      runtime.resetProof();
      expect(() => runtime.validateProof("missing proof"))
        .toThrow("did not prove use of the candidate runtime");
    } finally {
      runtime.remove();
    }
  });

  it("uses an allowlist for candidate runtime npm installation", () => {
    expect(isolatedNpmEnvironment({
      LANG: "en_US.UTF-8",
      LC_TEST: "retained",
      NODE_AUTH_TOKEN: "removed",
      npm_config_token: "removed",
    })).toEqual({LANG: "en_US.UTF-8", LC_TEST: "retained"});
  });

  it("routes every frozen TypeScript process matrix through the injected runtime", () => {
    for (const file of [
      "cli-help-process.test.ts",
      "cli-parser-process.test.ts",
      "daemon-compatibility.test.ts",
      "doctor.test.ts",
      "guarded-remote-process.test.ts",
      "human-output-process.test.ts",
      "local-process-matrix.test.ts",
      "relay-identity-matrix.test.ts",
    ]) {
      const contents = readFileSync(
        join(repositoryRoot, "packages", "agent-commons", "test", file),
        "utf8",
      );
      expect(contents, file).toContain('from "./m7-candidate-runtime.js"');
      expect(contents, file).not.toContain('join(packageRoot, "dist", "cli", "commons.js")');
    }
    const cliManifestProducer = readFileSync(
      join(
        repositoryRoot,
        "packages",
        "agent-commons",
        "scripts",
        "verify-python-cli-manifest.mjs",
      ),
      "utf8",
    );
    expect(cliManifestProducer).toContain("resolveCandidateRuntimeEnvironment");
    expect(cliManifestProducer).toContain("typescriptRuntime.typescriptCli");
    expect(cliManifestProducer).toContain("if (typescriptRuntime.candidate)");

    const runtimeLoader = readFileSync(
      join(repositoryRoot, "packages", "agent-commons", "test", "m7-candidate-runtime.ts"),
      "utf8",
    );
    expect(runtimeLoader).not.toMatch(/^import \{[^\n]+\} from "\.\.\/src\//mu);
    expect(runtimeLoader).toContain("runtime.candidate\n  ? await loadCandidateModules()");

    const runner = readFileSync(join(repositoryRoot, "scripts", "run-m7-gate.mjs"), "utf8");
    expect(runner).toContain("source identity changed while producing M12 M7 evidence");
    expect(runner).toContain('validateProof("frozen Python compatibility matrix")');
    const reportWrite = runner.lastIndexOf("writeReport(report");
    expect(runner.lastIndexOf("candidateRuntime?.remove()", reportWrite))
      .toBeLessThan(reportWrite);
  });
});
