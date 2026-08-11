import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  containsPrivateEvidence,
  createAdopterEvidence,
  readEvidenceReport,
  validateLinuxAcceptance,
  validateMacosAcceptance,
  validateSelfHostingAcceptance,
  validateUpgradeRollbackAcceptance,
} from "../src/create-adopter-evidence.ts";

type JsonObject = Record<string, unknown>;

const directories: string[] = [];
const images = {
  arm64: "node:24.14.0-bookworm-slim@sha256:b3e8b37cd3102ef30c77d039f15baffe72c18fa23058c6e18b75a2e2faaad2e3",
  x64: "node:24.14.0-bookworm-slim@sha256:4bd6219054c8bebcd26a66bfd8ca0bd6e1024b4b97474c59bb7ee3bbcbef4fe8",
} as const;

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function git(root: string, ...arguments_: string[]): string {
  return execFileSync("git", arguments_, {cwd: root, encoding: "utf8"}).trim();
}

function validLinuxReport(
  architecture: "arm64" | "x64" = "arm64",
  identity = {digest: "d".repeat(64), package: "agent-commons@0.5.0-alpha.2"},
): JsonObject {
  return {
    ok: true,
    platform: "linux",
    architecture,
    node: "v24.14.0",
    npm: "11.19.0",
    package: identity.package,
    tarball_sha256: identity.digest,
    image: images[architecture],
    source_checkout_mounted: false,
    doctor_ok: true,
    skills: ["codex", "claude-code", "cline"],
    runtime_adapters: ["codex", "claude-code", "cline"],
    collaboration: {
      acknowledgements: 1,
      agents: 3,
      broadcasts: 1,
      direct_messages: 1,
      fencing_takeovers: 1,
      lease_conflicts: 1,
      lease_renewals: 1,
      runtimes: ["codex", "claude-code", "cline"],
      tasks_completed: 1,
    },
    scopes: {
      disabled: true,
      local: true,
      local_agents: 1,
      network_canary_connections: 0,
    },
    uninstall_ok: true,
  };
}

function validUpgradeReport(
  current = {digest: "c".repeat(64), package: "agent-commons@0.5.0-alpha.2"},
  baseline = {digest: "b".repeat(64), package: "agent-commons@0.5.0-alpha.1"},
): JsonObject {
  return {
    ok: true,
    baseline: baseline.package,
    baseline_sha256: baseline.digest,
    current: current.package,
    current_sha256: current.digest,
    backup_generations: 3,
    persisted_tasks: 2,
    persisted_active_leases: 1,
    skill_refreshes: 3,
    runtime_adapter_refreshes: 9,
    sqlite_integrity: "ok",
    audit_integrity: "ok",
    elapsed_ms: 25,
  };
}

interface EvidenceFixture {
  baseline: string;
  candidate: string;
  currentManifest: JsonObject;
  inputs: Parameters<typeof createAdopterEvidence>[0];
  kit: string;
  linuxArm: string;
  output: string;
  repository: string;
}

function updateKitConsole(
  fixture: EvidenceFixture,
  update: (manifest: JsonObject) => void,
): JsonObject {
  const consolePath = join(fixture.kit, "CONSOLE-ARTIFACT.json");
  const console = JSON.parse(readFileSync(consolePath, "utf8")) as JsonObject;
  update(console);
  writeJson(consolePath, console);
  const kitManifestPath = join(fixture.kit, "artifact-manifest.json");
  const kitManifest = JSON.parse(readFileSync(kitManifestPath, "utf8")) as JsonObject;
  const consoleSection = kitManifest["console"] as JsonObject;
  consoleSection["artifact_manifest_sha256"] = sha256(readFileSync(consolePath));
  consoleSection["files"] = console["files"];
  consoleSection["package"] = console["package"];
  writeJson(kitManifestPath, kitManifest);
  return console;
}

function evidenceFixture(options: {
  baselineVersion?: string;
  currentVersion?: string;
  nestedRepositoryRoot?: boolean;
} = {}): EvidenceFixture {
  const root = mkdtempSync(join(tmpdir(), "commons-adopter-evidence-test-"));
  directories.push(root);
  const baselineVersion = options.baselineVersion ?? "0.5.0-alpha.1";
  const currentVersion = options.currentVersion ?? "0.5.0-alpha.2";
  const worktree = join(root, "repository");
  const repository = options.nestedRepositoryRoot ? join(worktree, "nested") : worktree;
  const packageRoot = join(repository, "packages", "agent-commons");
  const compatibilityRoot = join(repository, "compatibility", "reports");
  mkdirSync(packageRoot, {recursive: true});
  mkdirSync(compatibilityRoot, {recursive: true});
  writeJson(join(packageRoot, "package.json"), {
    name: "agent-commons",
    version: currentVersion,
  });
  writeJson(join(compatibilityRoot, `typescript-${currentVersion}.json`), {
    knownLimitations: ["Synthetic fixture limitation."],
  });
  writeFileSync(join(repository, "package-lock.json"), "{\"lockfileVersion\":3}\n");
  git(worktree, "init", "--quiet");
  git(worktree, "config", "user.email", "fixture@example.invalid");
  git(worktree, "config", "user.name", "Fixture User");
  git(worktree, "add", ".");
  git(worktree, "commit", "--quiet", "-m", "fixture");
  const source = {
    commit: git(worktree, "rev-parse", "HEAD"),
    lockfile_sha256: sha256(readFileSync(join(repository, "package-lock.json"))),
    tree: git(worktree, "rev-parse", "HEAD^{tree}"),
  };
  const candidate = join(root, "candidate");
  const baseline = join(root, "baseline");
  mkdirSync(candidate);
  mkdirSync(baseline);
  const currentFilename = `agent-commons-${currentVersion}.tgz`;
  const currentTarball = Buffer.from("current exact package\n");
  const currentDigest = sha256(currentTarball);
  const currentManifest = {
    schema_version: 1,
    package: `agent-commons@${currentVersion}`,
    source,
    tarball: {
      bytes: currentTarball.length,
      name: currentFilename,
      sha256: currentDigest,
    },
  };
  writeFileSync(join(candidate, currentFilename), currentTarball);
  writeFileSync(join(candidate, "SHA256SUMS"), `${currentDigest}  ${currentFilename}\n`);
  writeJson(join(candidate, "RELEASE-CANDIDATE.json"), currentManifest);
  writeJson(join(candidate, `agent-commons-${currentVersion}.cdx.json`), {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
  });
  const baselineFilename = `agent-commons-${baselineVersion}.tgz`;
  const baselineTarball = Buffer.from("baseline exact package\n");
  const baselineDigest = sha256(baselineTarball);
  writeFileSync(join(baseline, baselineFilename), baselineTarball);
  writeFileSync(join(baseline, "SHA256SUMS"), `${baselineDigest}  ${baselineFilename}\n`);
  writeJson(join(baseline, "RELEASE-CANDIDATE.json"), {
    schema_version: 1,
    package: `agent-commons@${baselineVersion}`,
    source,
    tarball: {
      bytes: baselineTarball.length,
      name: baselineFilename,
      sha256: baselineDigest,
    },
  });
  const kit = join(root, "kit");
  mkdirSync(kit);
  mkdirSync(join(kit, "console-dist"));
  writeFileSync(join(kit, "agent-commons.tgz"), currentTarball);
  writeJson(join(kit, "RELEASE-CANDIDATE.json"), currentManifest);
  const consoleContents = Buffer.from("<!doctype html><div id=\"root\"></div>\n");
  writeFileSync(join(kit, "console-dist", "index.html"), consoleContents);
  const consoleFiles = [{
    path: "index.html",
    sha256: sha256(consoleContents),
    size_bytes: consoleContents.length,
  }];
  const consoleManifest = {
    schema_version: 1,
    artifact: "agent-commons-console",
    package: `@agent-commons/console@${currentVersion}`,
    source,
    build: {
      command: "npm run build --workspace @agent-commons/console",
      node: "v24.14.0",
      npm: "11.19.0",
    },
    files: consoleFiles,
  };
  writeJson(join(kit, "CONSOLE-ARTIFACT.json"), consoleManifest);
  writeJson(join(kit, "artifact-manifest.json"), {
    format: "agent-commons-self-hosting-context",
    version: 4,
    source,
    package: {
      bytes: currentTarball.length,
      original_filename: currentFilename,
      context_filename: "agent-commons.tgz",
      identity_manifest: "RELEASE-CANDIDATE.json",
      identity_manifest_sha256: sha256(readFileSync(join(kit, "RELEASE-CANDIDATE.json"))),
      identity: currentManifest,
      sha256: currentDigest,
    },
    console: {
      artifact_manifest: "CONSOLE-ARTIFACT.json",
      artifact_manifest_sha256: sha256(readFileSync(join(kit, "CONSOLE-ARTIFACT.json"))),
      package: consoleManifest.package,
      files: consoleFiles,
    },
  });
  const macos = join(root, "macos.json");
  const linuxArm = join(root, "linux-arm.json");
  const linuxX64 = join(root, "linux-x64.json");
  const upgrade = join(root, "upgrade.json");
  const selfHosting = join(root, "self-hosting.json");
  const identity = {digest: currentDigest, package: currentManifest.package};
  writeJson(macos, {
    ok: true,
    exact_tarball: true,
    retained_release_candidate: true,
    package: currentManifest.package,
    tarball_sha256: currentDigest,
    npm: "11.19.0",
    matrix: {
      ok: true,
      platform: "exact-package-darwin",
      architecture: "arm64",
      node: "v24.14.0",
      runtimes: ["codex", "claude-code", "cline"],
    },
    adopter_workflow: {
      ok: true,
      scopes: {
        disabled: true,
        local: true,
        network_canary_connections: 0,
      },
    },
  });
  writeJson(linuxArm, validLinuxReport("arm64", identity));
  writeJson(linuxX64, validLinuxReport("x64", identity));
  writeJson(upgrade, validUpgradeReport(
    {digest: currentDigest, package: currentManifest.package},
    {digest: baselineDigest, package: `agent-commons@${baselineVersion}`},
  ));
  writeJson(selfHosting, {
    ok: true,
    package: currentManifest.package,
    package_sha256: currentDigest,
    source_commit: source.commit,
    non_root: true,
    relay_private: true,
    tls_proxy: true,
    relay_crash_restart_count: 1,
    graceful_shutdown: true,
    backup_restore: true,
    pre_backup_state_restored: true,
    post_backup_state_removed: true,
    relay_image_id: `sha256:${"a".repeat(64)}`,
    console_image_id: `sha256:${"b".repeat(64)}`,
    elapsed_seconds: 23,
  });
  const output = join(root, "evidence");
  return {
    baseline,
    candidate,
    currentManifest,
    inputs: {
      baselineCandidateDirectory: baseline,
      candidateDirectory: candidate,
      linuxReports: [linuxArm, linuxX64],
      macosReport: macos,
      outputDirectory: output,
      repositoryRoot: repository,
      selfHostingKit: kit,
      selfHostingReport: selfHosting,
      upgradeReport: upgrade,
    },
    kit,
    linuxArm,
    output,
    repository,
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("M12 adopter evidence privacy", () => {
  it("rejects local homes, temporary paths, tokens, and private keys", () => {
    expect(containsPrivateEvidence("/Users/example/work")).toBe(true);
    expect(containsPrivateEvidence("/home/example/.commons")).toBe(true);
    expect(containsPrivateEvidence("/private/tmp/candidate")).toBe(true);
    expect(containsPrivateEvidence(["/private/var", "folders/aa/private/report"].join("/")))
      .toBe(true);
    expect(containsPrivateEvidence(["/var", "tmp/private-report"].join("/"))).toBe(true);
    expect(containsPrivateEvidence("COMMONS_RELAY_TOKEN=secret")).toBe(true);
    expect(containsPrivateEvidence(["npm_", "A".repeat(32)].join(""))).toBe(true);
    expect(containsPrivateEvidence(["ghp_", "B".repeat(32)].join(""))).toBe(true);
    expect(containsPrivateEvidence(["Authorization: Bearer", "header.payload.signature"].join(" ")))
      .toBe(true);
    expect(containsPrivateEvidence("debug: Authorization: Basic dXNlcjpwYXNz")).toBe(true);
    expect(containsPrivateEvidence("debug: Cookie: session=secret")).toBe(true);
    expect(containsPrivateEvidence(JSON.stringify({cookie: "session=value"}))).toBe(true);
    expect(containsPrivateEvidence(JSON.stringify({token: "lowercase-secret"}))).toBe(true);
    expect(containsPrivateEvidence(["-----BEGIN", "PRIVATE KEY-----"].join(" "))).toBe(true);
  });

  it("accepts package, image, platform, and synthetic workflow evidence", () => {
    expect(containsPrivateEvidence(JSON.stringify({
      package: "agent-commons@0.5.0-alpha.1",
      image: "sha256:abc",
      platform: "linux",
      project: "m12-clean-room",
      token_count: 0,
    }))).toBe(false);
  });

  it("rejects sensitive data in copied JSON artifacts before creating an output", () => {
    const fixture = evidenceFixture();
    writeJson(join(fixture.candidate, "agent-commons-0.5.0-alpha.2.cdx.json"), {
      bomFormat: "CycloneDX",
      token: "short-sensitive-value",
    });
    expect(() => createAdopterEvidence(fixture.inputs)).toThrow(
      "candidate SBOM contains a private path or credential",
    );
    expect(() => statSync(fixture.output)).toThrow();
  });

  it("rejects credentials embedded in free-text report fields", () => {
    const fixture = evidenceFixture();
    const report = JSON.parse(readFileSync(fixture.inputs.macosReport, "utf8")) as JsonObject;
    report["debug"] = "Authorization: Basic dXNlcjpwYXNz";
    writeJson(fixture.inputs.macosReport, report);
    expect(() => createAdopterEvidence(fixture.inputs)).toThrow(
      "macOS report contains a private path or credential",
    );
  });

  it("requires complete self-hosting recovery evidence", () => {
    const report = {
      non_root: true,
      relay_private: true,
      tls_proxy: true,
      relay_crash_restart_count: 1,
      graceful_shutdown: true,
      backup_restore: true,
      pre_backup_state_restored: true,
      post_backup_state_removed: true,
      relay_image_id: `sha256:${"a".repeat(64)}`,
      console_image_id: `sha256:${"b".repeat(64)}`,
      elapsed_seconds: 23,
    };
    expect(() => validateSelfHostingAcceptance(report)).not.toThrow();
    expect(() => validateSelfHostingAcceptance({...report, relay_crash_restart_count: 0}))
      .toThrow("did not prove a Relay crash restart");
    expect(() => validateSelfHostingAcceptance({...report, tls_proxy: false}))
      .toThrow("did not prove tls_proxy");
  });

  it("reads pretty JSON reports and compact JSON after command logs", () => {
    const root = mkdtempSync(join(tmpdir(), "commons-evidence-report-"));
    try {
      const pretty = join(root, "pretty.json");
      const logged = join(root, "logged.txt");
      writeFileSync(
        pretty,
        `build output\n${JSON.stringify({ok: true, architecture: "arm64"}, null, 2)}\n`,
      );
      writeFileSync(logged, `build output\n${JSON.stringify({ok: true, architecture: "x64"})}\n`);
      expect(readEvidenceReport(pretty, "pretty report")).toMatchObject({
        ok: true,
        architecture: "arm64",
      });
      expect(readEvidenceReport(logged, "logged report")).toMatchObject({
        ok: true,
        architecture: "x64",
      });
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  });

  it("validates the nested exact-package macOS report", () => {
    const report = {
      exact_tarball: true,
      retained_release_candidate: true,
      matrix: {
        ok: true,
        platform: "exact-package-darwin",
        architecture: "arm64",
        node: "v24.14.0",
        runtimes: ["codex", "claude-code", "cline"],
      },
      adopter_workflow: {
        ok: true,
        scopes: {
          local: true,
          disabled: true,
          network_canary_connections: 0,
        },
      },
    };
    expect(validateMacosAcceptance(report)).toMatchObject({
      platform: "exact-package-darwin",
      architecture: "arm64",
    });
    expect(() => validateMacosAcceptance({
      ...report,
      matrix: {...report.matrix, runtimes: ["codex", "cline"]},
    })).toThrow("omitted a claimed runtime");
  });
});

describe("M12 Linux evidence validation", () => {
  const identity = {digest: "d".repeat(64), package: "agent-commons@0.5.0-alpha.2"};

  it("accepts only the complete report emitted by the pinned clean-room harness", () => {
    expect(validateLinuxAcceptance(validLinuxReport("arm64", identity), identity)).toEqual(
      validLinuxReport("arm64", identity),
    );
    expect(validateLinuxAcceptance(validLinuxReport("x64", identity), identity)).toEqual(
      validLinuxReport("x64", identity),
    );
  });

  it("rejects the former minimal-report bypass", () => {
    expect(() => validateLinuxAcceptance({
      ok: true,
      platform: "linux",
      architecture: "arm64",
      package: identity.package,
      tarball_sha256: identity.digest,
      source_checkout_mounted: false,
    }, identity)).toThrow("unexpected or missing fields");
  });

  it("rejects missing, extra, forged, and incomplete clean-room claims", () => {
    const missingDoctor = validLinuxReport("arm64", identity);
    delete missingDoctor["doctor_ok"];
    expect(() => validateLinuxAcceptance(missingDoctor, identity))
      .toThrow("unexpected or missing fields");

    expect(() => validateLinuxAcceptance({
      ...validLinuxReport("arm64", identity),
      image: images.x64,
    }, identity)).toThrow("invalid identity, isolation, or toolchain evidence");

    const incompleteCollaboration = validLinuxReport("arm64", identity);
    incompleteCollaboration["collaboration"] = {
      ...(incompleteCollaboration["collaboration"] as JsonObject),
      lease_conflicts: 0,
    };
    expect(() => validateLinuxAcceptance(incompleteCollaboration, identity))
      .toThrow("Linux lease conflicts must equal 1");

    const networkedScope = validLinuxReport("arm64", identity);
    networkedScope["scopes"] = {
      ...(networkedScope["scopes"] as JsonObject),
      network_canary_connections: 1,
    };
    expect(() => validateLinuxAcceptance(networkedScope, identity))
      .toThrow("Linux network canary connections must equal 0");

    expect(() => validateLinuxAcceptance({
      ...validLinuxReport("arm64", identity),
      token: "injected",
    }, identity)).toThrow("unexpected or missing fields");
  });
});

describe("M12 upgrade and rollback evidence validation", () => {
  const current = {digest: "c".repeat(64), package: "agent-commons@0.5.0-alpha.2"};
  const baseline = {digest: "b".repeat(64), package: "agent-commons@0.5.0-alpha.1"};

  it("projects the complete producer report", () => {
    const report = validUpgradeReport(current, baseline);
    expect(validateUpgradeRollbackAcceptance(report, current, baseline)).toEqual(report);
  });

  it("rejects the former six-field identity-only bypass", () => {
    expect(() => validateUpgradeRollbackAcceptance({
      ok: true,
      baseline: baseline.package,
      baseline_sha256: baseline.digest,
      current: current.package,
      current_sha256: current.digest,
      elapsed_ms: 1,
    }, current, baseline)).toThrow("unexpected or missing fields");
  });

  it.each([
    ["backup_generations", 2, "upgrade backup generations must equal 3"],
    ["persisted_tasks", "2", "persisted upgrade tasks must equal 2"],
    ["persisted_active_leases", 0, "persisted active leases must equal 1"],
    ["skill_refreshes", 2, "Skill refreshes must equal 3"],
    ["runtime_adapter_refreshes", 8, "runtime adapter refreshes must equal 9"],
    ["sqlite_integrity", "failed", "invalid identity or integrity evidence"],
    ["audit_integrity", false, "invalid identity or integrity evidence"],
    ["elapsed_ms", 0, "omitted a positive elapsed time"],
  ])("rejects invalid %s evidence", (field, value, message) => {
    expect(() => validateUpgradeRollbackAcceptance({
      ...validUpgradeReport(current, baseline),
      [field]: value,
    }, current, baseline)).toThrow(message);
  });

  it("rejects unexpected upgrade report claims", () => {
    expect(() => validateUpgradeRollbackAcceptance({
      ...validUpgradeReport(current, baseline),
      debug: "untrusted",
    }, current, baseline)).toThrow("unexpected or missing fields");
  });
});

describe("M12 adopter evidence identity", () => {
  it("selects compatibility evidence for an arbitrary valid candidate version", () => {
    const version = "7.8.9-preview.4+fixture";
    const fixture = evidenceFixture({currentVersion: version});

    expect(createAdopterEvidence(fixture.inputs)).toMatchObject({
      decision: "ready_for_release_owner_review",
      package: `agent-commons@${version}`,
    });
  });

  it("creates a sanitized bundle from exact source and full clean-room evidence", () => {
    const fixture = evidenceFixture();
    const previousUmask = process.umask(0o077);
    try {
      expect(createAdopterEvidence(fixture.inputs)).toMatchObject({
        decision: "ready_for_release_owner_review",
        package: "agent-commons@0.5.0-alpha.2",
      });
    } finally {
      process.umask(previousUmask);
    }
    expect(statSync(join(fixture.output, "RELEASE-CANDIDATE.json")).mode & 0o777)
      .toBe(0o644);
    expect(statSync(join(fixture.output, "SELF-HOSTING-MANIFEST.json")).mode & 0o777)
      .toBe(0o644);
    expect(statSync(join(fixture.output, "TEST-REPORTS.json")).mode & 0o777)
      .toBe(0o644);
    const reports = JSON.parse(
      readFileSync(join(fixture.output, "TEST-REPORTS.json"), "utf8"),
    ) as JsonObject;
    expect((reports["linux"] as JsonObject[])).toHaveLength(2);
  });

  it("rejects a nested directory masquerading as the repository root", () => {
    const fixture = evidenceFixture({nestedRepositoryRoot: true});
    expect(() => createAdopterEvidence(fixture.inputs)).toThrow(
      "repository root must be the Git worktree root",
    );
  });

  it.each([
    ["commit", "f".repeat(40)],
    ["tree", "e".repeat(40)],
    ["lockfile_sha256", "d".repeat(64)],
  ])("rejects a candidate %s not bound to the current checkout", (field, value) => {
    const fixture = evidenceFixture();
    writeJson(join(fixture.candidate, "RELEASE-CANDIDATE.json"), {
      ...fixture.currentManifest,
      source: {
        ...(fixture.currentManifest["source"] as JsonObject),
        [field]: value,
      },
    });
    expect(() => createAdopterEvidence(fixture.inputs)).toThrow(
      "candidate source identity differs from the current repository checkout",
    );
  });

  it("rejects a self-hosting kit from a different source identity", () => {
    const fixture = evidenceFixture();
    const manifestPath = join(fixture.kit, "artifact-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as JsonObject;
    writeJson(manifestPath, {
      ...manifest,
      source: {
        ...(manifest["source"] as JsonObject),
        tree: "e".repeat(40),
      },
    });
    expect(() => createAdopterEvidence(fixture.inputs)).toThrow(
      "self-hosting kit source identity differs from candidate",
    );
  });

  it("rejects a self-hosting kit with a missing Console package identity", () => {
    const fixture = evidenceFixture();
    const consolePath = join(fixture.kit, "CONSOLE-ARTIFACT.json");
    const console = JSON.parse(readFileSync(consolePath, "utf8")) as JsonObject;
    delete console["package"];
    writeJson(consolePath, console);
    expect(() => createAdopterEvidence(fixture.inputs)).toThrow(
      "self-hosting Console manifest has unexpected or missing fields",
    );
  });

  it("accepts the producer's Node 24 Console contract and zero-byte files", () => {
    const fixture = evidenceFixture();
    const consoleFile = join(fixture.kit, "console-dist", "index.html");
    writeFileSync(consoleFile, "");
    updateKitConsole(fixture, (console) => {
      (console["build"] as JsonObject)["node"] = "v24.99.1";
      console["files"] = [{
        path: "index.html",
        sha256: sha256(Buffer.alloc(0)),
        size_bytes: 0,
      }];
    });
    expect(() => createAdopterEvidence(fixture.inputs)).not.toThrow();
  });

  it("rejects a Console artifact produced outside Node 24", () => {
    const fixture = evidenceFixture();
    updateKitConsole(fixture, (console) => {
      (console["build"] as JsonObject)["node"] = "v25.0.0";
    });
    expect(() => createAdopterEvidence(fixture.inputs)).toThrow(
      "self-hosting Console build toolchain is invalid",
    );
  });

  it.skipIf(process.platform === "win32")(
    "rejects an intermediate symlink escaping console-dist",
    () => {
      const fixture = evidenceFixture();
      const outside = join(fixture.kit, "outside-console");
      mkdirSync(outside);
      const contents = Buffer.from("escaped console asset\n");
      writeFileSync(join(outside, "app.js"), contents);
      symlinkSync(outside, join(fixture.kit, "console-dist", "assets"), "dir");
      updateKitConsole(fixture, (console) => {
        console["files"] = [{
          path: "assets/app.js",
          sha256: sha256(contents),
          size_bytes: contents.length,
        }];
      });
      expect(() => createAdopterEvidence(fixture.inputs)).toThrow(
        "self-hosting Console paths must not contain symlinks",
      );
    },
  );
});
