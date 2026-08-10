import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {create as createTar} from "tar";
import {afterEach, describe, expect, it} from "vitest";
import {
  inspectNpmTarball,
  validateExtractedFilesystem,
  validateReleaseSource,
  verifyProvenanceStatement,
  type ExtractedFilesystemPolicy,
} from "../src/check-release.ts";
import {
  captureCandidateReleaseIdentity,
  captureCandidateSourceIdentity,
  createIsolatedBuildEnvironment,
} from "../src/check-release-candidate.ts";

const temporaryDirectories: string[] = [];

function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(root);
  return root;
}

function write(path: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, content, {encoding: "utf8", mode});
}

function packageJson(version = "0.5.0-alpha.0"): Record<string, unknown> {
  return {
    name: "agent-commons",
    version,
    description: "Private self-hosted coordination fixture",
    type: "module",
    license: "Apache-2.0",
    author: "T54 Labs",
    homepage: "https://github.com/t54-labs/commons-ts#readme",
    repository: {type: "git", url: "git+https://github.com/t54-labs/commons-ts.git"},
    bugs: {url: "https://github.com/t54-labs/commons-ts/issues"},
    engines: {node: ">=24 <25", npm: ">=11.5.1 <13"},
    bin: {commons: "./dist/cli/commons.js", commonsd: "./dist/cli/commonsd.js"},
    exports: {".": {types: "./dist/index.d.ts", import: "./dist/index.js"}},
    files: [
      "dist/**/*.d.ts",
      "dist/**/*.js",
      "dist/**/*.json",
      "!dist/testing/**",
      "protocol",
      "skill",
      "README.md",
      "LICENSE",
      "NOTICE",
    ],
    publishConfig: {access: "public", provenance: true},
    dependencies: {fixture: "1.2.3"},
  };
}

function sourceFixture(version = "0.5.0-alpha.0"): string {
  const root = temporaryRoot("commons-release-source-");
  write(
    join(root, "package.json"),
    `${JSON.stringify({license: "Apache-2.0", packageManager: "npm@11.19.0"}, null, 2)}\n`,
  );
  write(
    join(root, "packages", "agent-commons", "package.json"),
    `${JSON.stringify(packageJson(version), null, 2)}\n`,
  );
  for (const [path, value] of [
    ["LICENSE", "fixture license\n"],
    ["NOTICE", "fixture notice\n"],
  ] as const) {
    write(join(root, path), value);
    write(join(root, "packages", "agent-commons", path), value);
  }
  for (const path of [
    "packages/agent-commons/README.md",
    "packages/agent-commons/protocol/console.openapi.json",
    "packages/agent-commons/protocol/console.schema.json",
    "packages/agent-commons/skill/SKILL.md",
    "packages/agent-commons/skill/cline-rule.md",
  ]) {
    write(join(root, path), path.endsWith(".json") ? "{}\n" : "fixture\n");
  }
  return root;
}

async function tarballFixture(
  root: string,
  includePrivateState = false,
  corruptPackage = false,
  includeReleaseInternals = false,
): Promise<string> {
  const staging = temporaryRoot("commons-release-tar-");
  const packageRoot = join(staging, "package");
  const sourcePackage = join(root, "packages", "agent-commons");
  const manifest = packageJson();
  if (corruptPackage) {
    manifest["repository"] = {type: "git", url: "git+https://github.com/example/other.git"};
  }
  write(join(packageRoot, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const path of ["LICENSE", "NOTICE", "README.md"] as const) {
    const value = path === "LICENSE" ? "fixture license\n" : path === "NOTICE" ? "fixture notice\n" : "fixture\n";
    write(join(packageRoot, path), value);
  }
  write(join(packageRoot, "dist", "cli", "commons.js"), "#!/usr/bin/env node\n", 0o755);
  write(join(packageRoot, "dist", "cli", "commonsd.js"), "#!/usr/bin/env node\n", 0o755);
  if (!corruptPackage) {
    write(join(packageRoot, "dist", "index.js"), "export {};\n");
    write(join(packageRoot, "dist", "index.d.ts"), "export {};\n");
  }
  write(join(packageRoot, "protocol", "console.openapi.json"), "{}\n");
  write(join(packageRoot, "protocol", "console.schema.json"), "{}\n");
  write(join(packageRoot, "skill", "SKILL.md"), "fixture\n");
  write(join(packageRoot, "skill", "cline-rule.md"), "fixture\n");
  if (includePrivateState) write(join(packageRoot, ".env"), "fixture=true\n");
  if (includeReleaseInternals) {
    write(join(packageRoot, "dist", "testing", "runner.js"), "export {};\n");
    write(join(packageRoot, "dist", "index.js.map"), "{}\n");
  }
  expect(sourcePackage).toContain("packages/agent-commons");
  const tarball = join(staging, "agent-commons-0.5.0-alpha.0.tgz");
  await createTar({cwd: staging, file: tarball, gzip: true, portable: true}, ["package"]);
  return tarball;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("TypeScript release artifact checks", () => {
  it("constructs the build environment from an allowlist", () => {
    const home = temporaryRoot("commons-release-home-");
    const poisoned = {
      GIT_ASKPASS: process.env["GIT_ASKPASS"],
      NETRC: process.env["NETRC"],
      NODE_OPTIONS: process.env["NODE_OPTIONS"],
      PATH: process.env["PATH"],
      SSH_AUTH_SOCK: process.env["SSH_AUTH_SOCK"],
    };
    process.env["GIT_ASKPASS"] = "/tmp/untrusted-askpass";
    process.env["NETRC"] = "/tmp/untrusted-netrc";
    process.env["NODE_OPTIONS"] = "--require /tmp/untrusted-bootstrap";
    process.env["PATH"] = "/tmp/untrusted-path";
    process.env["SSH_AUTH_SOCK"] = "/tmp/untrusted-agent";
    try {
      const environment = createIsolatedBuildEnvironment(join(home, "build-home"));
      for (const name of ["GIT_ASKPASS", "NETRC", "NODE_OPTIONS", "SSH_AUTH_SOCK"]) {
        expect(environment[name]).toBeUndefined();
      }
      expect(environment["PATH"]).not.toContain("untrusted");
      expect(environment["npm_config_ignore_scripts"]).toBe("true");
    } finally {
      for (const [name, value] of Object.entries(poisoned)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("binds retained candidates to one clean committed source identity", () => {
    const root = temporaryRoot("commons-release-identity-");
    const lockfile = "{\"lockfileVersion\":3}\n";
    write(join(root, "package-lock.json"), lockfile);
    write(join(root, "source.txt"), "source\n");
    const runGit = (...args: string[]): void => {
      const result = spawnSync("git", args, {cwd: root, encoding: "utf8"});
      if (result.status !== 0) throw new Error(result.stderr);
    };
    runGit("init", "--quiet");
    runGit("config", "user.email", "fixture@example.invalid");
    runGit("config", "user.name", "Fixture User");
    runGit("add", ".");
    runGit("commit", "--quiet", "-m", "candidate source");

    expect(captureCandidateSourceIdentity(root)).toEqual({
      commit: expect.stringMatching(/^[a-f0-9]{40,64}$/u),
      lockfile_sha256: createHash("sha256").update(lockfile).digest("hex"),
      tree: expect.stringMatching(/^[a-f0-9]{40,64}$/u),
    });
    write(join(root, "source.txt"), "dirty\n");
    expect(() => captureCandidateSourceIdentity(root)).toThrow("clean and committed");
  });

  it("binds strict candidates to one annotated stable tag object", () => {
    const root = temporaryRoot("commons-release-tag-identity-");
    write(join(root, "package-lock.json"), "{\"lockfileVersion\":3}\n");
    write(join(root, "source.txt"), "source\n");
    const runGit = (...args: string[]): void => {
      const result = spawnSync("git", args, {cwd: root, encoding: "utf8"});
      if (result.status !== 0) throw new Error(result.stderr);
    };
    runGit("init", "--quiet");
    runGit("config", "user.email", "fixture@example.invalid");
    runGit("config", "user.name", "Fixture User");
    runGit("add", ".");
    runGit("commit", "--quiet", "-m", "candidate source");
    runGit("tag", "--annotate", "v0.5.0", "--message", "Release v0.5.0");

    expect(captureCandidateReleaseIdentity(root, "v0.5.0")).toEqual({
      tag: "v0.5.0",
      tag_object_sha: expect.stringMatching(/^[a-f0-9]{40,64}$/u),
    });
    runGit("tag", "v0.5.1");
    expect(() => captureCandidateReleaseIdentity(root, "v0.5.1")).toThrow(
      "annotated tag object",
    );
    expect(() => captureCandidateReleaseIdentity(root, "v0.5.0-rc.1")).toThrow(
      "stable vMAJOR.MINOR.PATCH",
    );
  });

  it("accepts canonical package URLs and rejects missing metadata or drifting legal files", () => {
    const root = sourceFixture();
    expect(validateReleaseSource(root).failures).toEqual([]);
    const missingUrls = packageJson();
    delete missingUrls["homepage"];
    delete missingUrls["repository"];
    delete missingUrls["bugs"];
    write(
      join(root, "packages", "agent-commons", "package.json"),
      `${JSON.stringify(missingUrls, null, 2)}\n`,
    );
    expect(validateReleaseSource(root).failures.map((failure) => failure.code)).toEqual(
      expect.arrayContaining(["package_homepage", "package_repository", "package_bugs"]),
    );
    write(
      join(root, "packages", "agent-commons", "package.json"),
      `${JSON.stringify(packageJson(), null, 2)}\n`,
    );
    write(join(root, "packages", "agent-commons", "NOTICE"), "different notice\n");
    expect(validateReleaseSource(root).failures).toContainEqual({
      code: "package_legal_file_mismatch",
      path: "NOTICE",
    });
  });

  it("keeps final tag and onboarding-pin requirements strict-only", () => {
    const root = sourceFixture();
    expect(validateReleaseSource(root).failures).toEqual([]);
    expect(validateReleaseSource(root, "v0.5.0").failures.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        "changelog_missing",
        "prerelease_version_tagged",
        "release_pin_document_missing",
        "tag_version_mismatch",
      ]),
    );
  });

  it("binds a strict release to an annotated tag at a clean HEAD", () => {
    const root = sourceFixture("0.5.0");
    const pin = "Install agent-commons@0.5.0.\n";
    for (const path of [
      "README.md",
      "docs/getting-started.md",
      "docs/team-onboarding.md",
      "packages/agent-commons/README.md",
      "packages/agent-commons/skill/SKILL.md",
    ]) {
      write(join(root, path), pin);
    }
    write(join(root, "CHANGELOG.md"), "# Changelog\n\n## [0.5.0]\n\n- Fixture.\n");
    const runGit = (...args: string[]): void => {
      const result = spawnSync("git", args, {cwd: root, encoding: "utf8"});
      if (result.status !== 0) throw new Error(result.stderr);
    };
    runGit("init", "--quiet");
    runGit("config", "user.email", "fixture@example.invalid");
    runGit("config", "user.name", "Fixture User");
    runGit("add", ".");
    runGit("commit", "--quiet", "-m", "release fixture");
    runGit("tag", "-a", "v0.5.0", "-m", "Release v0.5.0");

    expect(validateReleaseSource(root, "v0.5.0").failures).toEqual([]);
    write(join(root, "README.md"), `${pin}dirty\n`);
    expect(validateReleaseSource(root, "v0.5.0").failures).toContainEqual({
      code: "release_worktree_not_clean",
      path: "git-worktree",
    });
  });

  it("inspects a complete npm archive and rejects private state paths", async () => {
    const root = sourceFixture();
    const source = validateReleaseSource(root);
    const clean = await inspectNpmTarball(root, await tarballFixture(root), source);
    expect(clean.failures).toEqual([]);
    expect(clean.entry_count).toBeGreaterThanOrEqual(10);

    const internal = await tarballFixture(root, false, false, true);
    expect((await inspectNpmTarball(root, internal, source)).failures).toEqual([]);
    expect((await inspectNpmTarball(root, internal, source, true)).failures).toEqual(
      expect.arrayContaining([
        {code: "release_source_map", path: "package/dist/index.js.map"},
        {code: "release_test_runtime", path: "package/dist/testing/runner.js"},
      ]),
    );

    const unsafe = await inspectNpmTarball(
      root,
      await tarballFixture(root, true),
      source,
    );
    expect(unsafe.failures).toEqual(
      expect.arrayContaining([
        {code: "archive_path_not_allowed", path: "package/.env"},
        {code: "archive_private_state_path", path: "package/.env"},
      ]),
    );

    const corrupted = await inspectNpmTarball(
      root,
      await tarballFixture(root, false, true),
      source,
    );
    expect(corrupted.failures).toEqual(
      expect.arrayContaining([
        {code: "archive_asset_mismatch", path: "package/package.json"},
        {code: "archive_required_path_missing", path: "package/dist/index.d.ts"},
        {code: "archive_required_path_missing", path: "package/dist/index.js"},
      ]),
    );

    const boundedTarball = await tarballFixture(root);
    const compressedLimit = await inspectNpmTarball(root, boundedTarball, source, false, {
      maximumArchiveBytes: 16,
      maximumEntries: 100,
      maximumFileBytes: 1024,
    });
    expect(compressedLimit.failures).toContainEqual({
      code: "archive_compressed_size_limit",
      path: "tarball",
    });
    expect(compressedLimit.sha256).toBe("");
    const entryLimit = await inspectNpmTarball(root, boundedTarball, source, false, {
      maximumArchiveBytes: 1024 * 1024,
      maximumEntries: 2,
      maximumFileBytes: 1024 * 1024,
    });
    expect(entryLimit.failures).toContainEqual({code: "archive_resource_limit", path: "tarball"});
  });

  it("binds provenance to package identity, digest, GitHub workflow, and repository", () => {
    const expected = {
      gitCommit: "c".repeat(40),
      packageName: "agent-commons",
      repository: "https://github.com/t54-labs/commons-ts",
      sha256: "a".repeat(64),
      version: "0.5.0",
      workflowPath: ".github/workflows/release.yml",
      workflowRef: "refs/tags/v0.5.0",
    };
    const statement = {
      _type: "https://in-toto.io/Statement/v1",
      subject: [
        {name: "pkg:npm/agent-commons@0.5.0", digest: {sha256: expected.sha256}},
      ],
      predicateType: "https://slsa.dev/provenance/v1",
      predicate: {
        buildDefinition: {
          buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
          externalParameters: {
            workflow: {
              path: expected.workflowPath,
              ref: expected.workflowRef,
              repository: expected.repository,
            },
          },
          resolvedDependencies: [
            {
              uri: `git+${expected.repository}@${expected.workflowRef}`,
              digest: {gitCommit: expected.gitCommit},
            },
          ],
        },
        runDetails: {builder: {id: "https://github.com/actions/runner/github-hosted"}},
      },
    };
    expect(verifyProvenanceStatement(statement, expected)).toEqual([]);
    expect(
      verifyProvenanceStatement(
        {...statement, subject: [{name: "pkg:npm/agent-commons@0.5.0", digest: {sha256: "b".repeat(64)}}]},
        expected,
      ),
    ).toContainEqual({code: "provenance_subject_digest", path: "provenance"});
    const wrongRepository = structuredClone(statement);
    wrongRepository.predicate.buildDefinition.externalParameters.workflow.repository =
      "https://github.com/example/other";
    expect(verifyProvenanceStatement(wrongRepository, expected)).toContainEqual({
      code: "provenance_repository",
      path: "provenance",
    });
    const fakeBuilder = structuredClone(statement);
    fakeBuilder.predicate.runDetails.builder.id = "https://evil.invalid/contains-github";
    expect(verifyProvenanceStatement(fakeBuilder, expected)).toContainEqual({
      code: "provenance_builder",
      path: "provenance",
    });
    const wrongWorkflow = structuredClone(statement);
    wrongWorkflow.predicate.buildDefinition.externalParameters.workflow.path =
      ".github/workflows/other.yml";
    expect(verifyProvenanceStatement(wrongWorkflow, expected)).toContainEqual({
      code: "provenance_workflow",
      path: "provenance",
    });
  });

  it.skipIf(process.platform === "win32")(
    "validates extracted image files, modes, state, secrets, and symlinks",
    () => {
      const root = temporaryRoot("commons-image-root-");
      write(join(root, "app", "commonsd"), "#!/usr/bin/env node\n", 0o755);
      write(join(root, "app", "package.json"), "{}\n");
      const policy: ExtractedFilesystemPolicy = {
        schemaVersion: 1,
        requiredFiles: ["app/commonsd", "app/package.json"],
        executableFiles: ["app/commonsd"],
      };
      expect(validateExtractedFilesystem(root, policy)).toEqual([]);

      const npmToken = ["npm_", "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF"].join("");
      write(join(root, ".env"), `_authToken=${npmToken}\n`);
      symlinkSync(join(root, "app", "package.json"), join(root, "app", "linked-package.json"));
      chmodSync(join(root, "app", "commonsd"), 0o644);
      const failures = validateExtractedFilesystem(root, policy);
      expect(failures.map((item) => item.code)).toEqual(
        expect.arrayContaining([
          "artifact_npm_token",
          "image_executable_mode",
          "image_private_state_path",
          "image_symlink",
        ]),
      );
      expect(JSON.stringify(failures)).not.toContain(npmToken);
    },
  );
});
