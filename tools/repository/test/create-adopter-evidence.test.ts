import {
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createAdopterEvidence} from "../src/create-adopter-evidence.ts";
import {
  cleanupEvidenceFixtures,
  evidenceFixture,
  type JsonObject,
  sha256,
  updateKitConsole,
  writeJson,
} from "./adopter-evidence-fixtures.ts";

afterEach(cleanupEvidenceFixtures);

describe("M12 adopter evidence identity", () => {
  it("selects compatibility evidence for an arbitrary valid candidate version", () => {
    const version = "7.8.9-preview.4+fixture";
    const fixture = evidenceFixture({currentVersion: version});

    expect(createAdopterEvidence(fixture.inputs)).toMatchObject({
      decision: "ready_for_release_owner_review",
      package: `agent-commons@${version}`,
    });
  });

  it("rejects missing or false frozen-oracle and executable-gate evidence", () => {
    const missingOracle = evidenceFixture({
      mutateCompatibility: (report) => {
        delete report["oracle"];
      },
    });
    expect(() => createAdopterEvidence(missingOracle.inputs)).toThrow("oracle must be an object");

    const falseOracle = evidenceFixture({
      mutateCompatibility: (report) => {
        (report["oracle"] as JsonObject)["role"] = false;
      },
    });
    expect(() => createAdopterEvidence(falseOracle.inputs))
      .toThrow("frozen Python oracle identity differs from source baseline");

    const falseGate = evidenceFixture({
      mutateCompatibility: (report) => {
        const gates = report["gates"] as JsonObject[];
        if (!gates[0]) throw new Error("fixture gate is missing");
        gates[0]["command"] = false;
      },
    });
    expect(() => createAdopterEvidence(falseGate.inputs))
      .toThrow("frozen-cli-process-matrix command differs from the required executable gate");
  });

  it("rejects an arbitrary compatibility fixture with only limitations", () => {
    const fixture = evidenceFixture({
      mutateCompatibility: (report) => {
        for (const key of Object.keys(report)) delete report[key];
        report["knownLimitations"] = ["Forged fixture limitation."];
      },
    });
    expect(() => createAdopterEvidence(fixture.inputs)).toThrow();
  });

  it("rejects an SBOM with the wrong schema, package, digest, or source identity", () => {
    const wrongSchema = evidenceFixture();
    const wrongSchemaSbom = JSON.parse(readFileSync(wrongSchema.sbom, "utf8")) as JsonObject;
    wrongSchemaSbom["specVersion"] = "1.4";
    writeJson(wrongSchema.sbom, wrongSchemaSbom);
    expect(() => createAdopterEvidence(wrongSchema.inputs))
      .toThrow("candidate SBOM has an unsupported CycloneDX schema");

    const wrongPackage = evidenceFixture();
    const wrongPackageSbom = JSON.parse(readFileSync(wrongPackage.sbom, "utf8")) as JsonObject;
    (wrongPackageSbom["metadata"] as JsonObject)["component"] = {
      ...((wrongPackageSbom["metadata"] as JsonObject)["component"] as JsonObject),
      name: "source-repack",
    };
    writeJson(wrongPackage.sbom, wrongPackageSbom);
    expect(() => createAdopterEvidence(wrongPackage.inputs))
      .toThrow("candidate SBOM component differs from the retained package");

    const wrongDigest = evidenceFixture();
    const wrongDigestSbom = JSON.parse(readFileSync(wrongDigest.sbom, "utf8")) as JsonObject;
    const digestComponent = (wrongDigestSbom["metadata"] as JsonObject)["component"] as JsonObject;
    digestComponent["hashes"] = [{alg: "SHA-256", content: "f".repeat(64)}];
    writeJson(wrongDigest.sbom, wrongDigestSbom);
    expect(() => createAdopterEvidence(wrongDigest.inputs))
      .toThrow("candidate SBOM digest differs from the retained tarball");

    const wrongSource = evidenceFixture();
    const wrongSourceSbom = JSON.parse(readFileSync(wrongSource.sbom, "utf8")) as JsonObject;
    const sourceComponent = (wrongSourceSbom["metadata"] as JsonObject)["component"] as JsonObject;
    const properties = sourceComponent["properties"] as JsonObject[];
    if (!properties[1]) throw new Error("fixture SBOM source property is missing");
    properties[1]["value"] = "e".repeat(40);
    writeJson(wrongSource.sbom, wrongSourceSbom);
    expect(() => createAdopterEvidence(wrongSource.inputs))
      .toThrow("candidate SBOM source or tarball properties differ from the candidate");
  });

  it("rejects an SBOM whose dependency inventory differs from the source-bound lockfile", () => {
    const fixture = evidenceFixture();
    const sbom = JSON.parse(readFileSync(fixture.sbom, "utf8")) as JsonObject;
    sbom["components"] = [];
    writeJson(fixture.sbom, sbom);

    expect(() => createAdopterEvidence(fixture.inputs))
      .toThrow("candidate SBOM differs from the exact production dependency closure");
  });

  it("rejects malformed or stale candidate SBOM serial identities", () => {
    const malformed = evidenceFixture();
    const malformedSbom = JSON.parse(readFileSync(malformed.sbom, "utf8")) as JsonObject;
    malformedSbom["serialNumber"] = "urn:uuid:------------------------------------";
    writeJson(malformed.sbom, malformedSbom);
    expect(() => createAdopterEvidence(malformed.inputs))
      .toThrow("candidate SBOM has an unsupported CycloneDX schema");

    const stale = evidenceFixture();
    const staleSbom = JSON.parse(readFileSync(stale.sbom, "utf8")) as JsonObject;
    staleSbom["serialNumber"] = "urn:uuid:aaaaaaaa-bbbb-5ccc-8ddd-eeeeeeeeeeee";
    writeJson(stale.sbom, staleSbom);
    expect(() => createAdopterEvidence(stale.inputs))
      .toThrow("candidate SBOM serial number differs from the retained tarball");
  });

  it("rejects source-only M7 evidence and a fresh source-repack digest", () => {
    const sourceOnly = evidenceFixture();
    const sourceOnlyReport = JSON.parse(readFileSync(sourceOnly.m7, "utf8")) as JsonObject;
    delete sourceOnlyReport["tarball_sha256"];
    writeJson(sourceOnly.m7, sourceOnlyReport);
    expect(() => createAdopterEvidence(sourceOnly.inputs))
      .toThrow("M7 run report has unexpected or missing fields");

    const sourceRepack = evidenceFixture();
    const sourceRepackReport = JSON.parse(readFileSync(sourceRepack.m7, "utf8")) as JsonObject;
    sourceRepackReport["tarball_sha256"] = sha256(Buffer.from("fresh source repack\n"));
    writeJson(sourceRepack.m7, sourceRepackReport);
    expect(() => createAdopterEvidence(sourceRepack.inputs))
      .toThrow("M7 run tarball differs from the exact candidate");
  });

  it("requires candidate-, oracle-, toolchain-, and gate-bound M7 run evidence", () => {
    const sourceRuntime = evidenceFixture();
    const sourceRuntimeReport = JSON.parse(readFileSync(sourceRuntime.m7, "utf8")) as JsonObject;
    (sourceRuntimeReport["candidate_runtime"] as JsonObject)["installed"] = false;
    writeJson(sourceRuntime.m7, sourceRuntimeReport);
    expect(() => createAdopterEvidence(sourceRuntime.inputs))
      .toThrow("M7 matrix did not use the retained candidate runtime");

    const repackedLifecycle = evidenceFixture();
    const repackedLifecycleReport = JSON.parse(
      readFileSync(repackedLifecycle.m7, "utf8"),
    ) as JsonObject;
    (repackedLifecycleReport["package_lifecycle"] as JsonObject)["retained_release_candidate"] = false;
    writeJson(repackedLifecycle.m7, repackedLifecycleReport);
    expect(() => createAdopterEvidence(repackedLifecycle.inputs))
      .toThrow("M7 package lifecycle did not use the retained candidate");

    const failedGate = evidenceFixture();
    const failedGateReport = JSON.parse(readFileSync(failedGate.m7, "utf8")) as JsonObject;
    ((failedGateReport["gates"] as JsonObject[])[2] as JsonObject)["passed"] = false;
    writeJson(failedGate.m7, failedGateReport);
    expect(() => createAdopterEvidence(failedGate.inputs)).toThrow("did not pass");

    const wrongSource = evidenceFixture();
    const wrongSourceReport = JSON.parse(readFileSync(wrongSource.m7, "utf8")) as JsonObject;
    (wrongSourceReport["source"] as JsonObject)["tree"] = "e".repeat(40);
    writeJson(wrongSource.m7, wrongSourceReport);
    expect(() => createAdopterEvidence(wrongSource.inputs))
      .toThrow("M7 run source identity differs from the exact candidate");

    const wrongToolchain = evidenceFixture();
    const wrongToolchainReport = JSON.parse(
      readFileSync(wrongToolchain.m7, "utf8"),
    ) as JsonObject;
    (wrongToolchainReport["toolchain"] as JsonObject)["node"] = "v18.20.8";
    writeJson(wrongToolchain.m7, wrongToolchainReport);
    expect(() => createAdopterEvidence(wrongToolchain.inputs))
      .toThrow("M7 run report used an unsupported toolchain");

    const wrongOracle = evidenceFixture();
    const wrongOracleReport = JSON.parse(readFileSync(wrongOracle.m7, "utf8")) as JsonObject;
    (wrongOracleReport["oracle"] as JsonObject)["sha256"] = "f".repeat(64);
    writeJson(wrongOracle.m7, wrongOracleReport);
    expect(() => createAdopterEvidence(wrongOracle.inputs))
      .toThrow("M7 run oracle differs from the validated compatibility oracle");
  });

  it("creates a sanitized bundle from exact source and full clean-room evidence", () => {
    const fixture = evidenceFixture();
    const previousUmask = process.umask(0o077);
    try {
      expect(createAdopterEvidence(fixture.inputs)).toMatchObject({
        decision: "ready_for_release_owner_review",
        package: "agent-commons@0.5.0-alpha.3",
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
    expect(reports["frozen_python_compatibility"]).toMatchObject({
      ok: true,
      package: "agent-commons@0.5.0-alpha.3",
      candidate_runtime: {
        installed: true,
        package: "agent-commons@0.5.0-alpha.3",
      },
      package_lifecycle: {retained_release_candidate: true},
      toolchain: {
        platform: "darwin",
        architecture: "arm64",
        node: "v24.14.0",
        npm: "11.19.0",
      },
    });
    const acceptance = JSON.parse(
      readFileSync(join(fixture.output, "M12-ACCEPTANCE.json"), "utf8"),
    ) as JsonObject;
    expect(acceptance["acceptance"]).toEqual({
      macos: true,
      linux: ["arm64", "x64"],
      clean_room_without_source_checkout: true,
      local_and_disabled_zero_network: true,
      process_isolated_codex_claude_cline_runtime_identity: true,
      authenticated_codex_native_host: false,
      tls_proxy: true,
      relay_crash_recovery: true,
      backup_restore: true,
      typescript_upgrade_rollback: true,
      frozen_python_oracle: true,
    });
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
    const selfHosting = JSON.parse(
      readFileSync(fixture.inputs.selfHostingReport, "utf8"),
    ) as JsonObject;
    selfHosting["kit_manifest_sha256"] = sha256(
      readFileSync(join(fixture.kit, "artifact-manifest.json")),
    );
    writeJson(fixture.inputs.selfHostingReport, selfHosting);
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
