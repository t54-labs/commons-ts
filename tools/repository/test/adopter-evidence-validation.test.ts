import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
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
import {
  cleanupEvidenceFixtures,
  evidenceFixture,
  images,
  type JsonObject,
  validAuthenticatedCodexReport,
  validLinuxReport,
  validMacosReport,
  validSelfHostingReport,
  validUpgradeReport,
  writeJson,
} from "./adopter-evidence-fixtures.ts";

afterEach(cleanupEvidenceFixtures);

describe("M12 adopter evidence privacy", () => {
  const macIdentity = {digest: "d".repeat(64), package: "agent-commons@0.5.0-alpha.3"};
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
    writeJson(join(fixture.candidate, "agent-commons-0.5.0-alpha.3.cdx.json"), {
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
    const kitDigest = "f".repeat(64);
    const report = validSelfHostingReport(kitDigest);
    expect(() => validateSelfHostingAcceptance(report, kitDigest)).not.toThrow();
    expect(() => validateSelfHostingAcceptance(
      {...report, relay_crash_restart_count: 0},
      kitDigest,
    ))
      .toThrow("did not prove a Relay crash restart");
    expect(() => validateSelfHostingAcceptance({...report, tls_proxy: false}, kitDigest))
      .toThrow("did not prove tls_proxy");
    expect(() => validateSelfHostingAcceptance(
      {...report, tls_console_sse_message: false},
      kitDigest,
    )).toThrow("did not prove tls_console_sse_message");
    expect(() => validateSelfHostingAcceptance(
      {...report, node: "v25.0.0"},
      kitDigest,
    )).toThrow("invalid Node, npm, or Compose evidence");
    expect(() => validateSelfHostingAcceptance(report, "e".repeat(64)))
      .toThrow("differs from the retained kit manifest");
    expect(() => validateSelfHostingAcceptance({...report, enriched_by_hand: true}, kitDigest))
      .toThrow("unexpected or missing fields");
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

  it("validates the complete nested exact-package macOS producer report", () => {
    const report = validMacosReport();
    expect(validateMacosAcceptance(report, macIdentity)).toMatchObject({
      platform: "exact-package-darwin",
      architecture: "arm64",
      node: "v24.14.0",
      npm: "11.19.0",
    });
    expect(() => validateMacosAcceptance({
      ...report,
      matrix: {...(report["matrix"] as JsonObject), runtimes: ["codex", "cline"]},
    }, macIdentity)).toThrow("macOS runtimes is invalid");
  });

  it("rejects Node 18 and incomplete remote collaboration evidence", () => {
    const report = validMacosReport();
    expect(() => validateMacosAcceptance({
      ...report,
      matrix: {...(report["matrix"] as JsonObject), node: "v18.20.8"},
    }, macIdentity)).toThrow("Node toolchain");

    const missingRemote = structuredClone(report);
    delete (missingRemote["adopter_workflow"] as JsonObject)["remote"];
    expect(() => validateMacosAcceptance(missingRemote, macIdentity))
      .toThrow("unexpected or missing fields");

    const incompleteRemote = structuredClone(report);
    const adopter = incompleteRemote["adopter_workflow"] as JsonObject;
    (adopter["remote"] as JsonObject)["lease_renewals"] = 0;
    expect(() => validateMacosAcceptance(incompleteRemote, macIdentity))
      .toThrow("macOS lease renewals must equal 1");
  });

  it("requires complete candidate-bound installation and uninstall evidence", () => {
    const report = validMacosReport();
    const missingInstallation = structuredClone(report);
    delete missingInstallation["installation"];
    expect(() => validateMacosAcceptance(missingInstallation, macIdentity))
      .toThrow("unexpected or missing fields");

    const wrongCandidate = structuredClone(report);
    (wrongCandidate["installation"] as JsonObject)["tarball_sha256"] = "e".repeat(64);
    expect(() => validateMacosAcceptance(wrongCandidate, macIdentity))
      .toThrow("not bound to the exact candidate");

    const missingBin = structuredClone(report);
    (missingBin["installation"] as JsonObject)["bins"] = ["commons"];
    expect(() => validateMacosAcceptance(missingBin, macIdentity))
      .toThrow("macOS installed bins is invalid");

    const onlineDoctor = structuredClone(report);
    const installation = onlineDoctor["installation"] as JsonObject;
    (installation["doctor"] as JsonObject)["connectivity_attempted"] = true;
    expect(() => validateMacosAcceptance(onlineDoctor, macIdentity))
      .toThrow("offline disabled-scope operation");

    const incompleteUninstall = structuredClone(report);
    (incompleteUninstall["installation"] as JsonObject)["bins_removed"] = ["commons"];
    expect(() => validateMacosAcceptance(incompleteUninstall, macIdentity))
      .toThrow("macOS removed bins is invalid");
  });

  it("validates the complete authenticated Codex producer schema", () => {
    const report = validMacosReport();
    report["authenticated_codex"] = validAuthenticatedCodexReport();
    expect(validateMacosAcceptance(report, macIdentity))
      .toMatchObject({authenticated_codex_native_host: true});

    const incomplete = structuredClone(report);
    const authenticated = incomplete["authenticated_codex"] as JsonObject;
    const runtime = authenticated["runtime"] as JsonObject;
    (runtime["event_counts"] as JsonObject)["tool_before"] = 0;
    expect(() => validateMacosAcceptance(incomplete, macIdentity))
      .toThrow("authenticated Codex event counts are invalid");

    const unexpected = structuredClone(report);
    (unexpected["authenticated_codex"] as JsonObject)["debug"] = true;
    expect(() => validateMacosAcceptance(unexpected, macIdentity))
      .toThrow("authenticated Codex evidence has unexpected or missing fields");
  });

  it("requires explicit current candidate identity for macOS evidence", () => {
    expect(() => validateMacosAcceptance(validMacosReport(), {
      digest: "e".repeat(64),
      package: macIdentity.package,
    })).toThrow("invalid candidate");
  });

  it("rejects the former minimal macOS report bypass", () => {
    expect(() => validateMacosAcceptance({
      ok: true,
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
        scopes: {local: true, disabled: true, network_canary_connections: 0},
      },
    }, macIdentity)).toThrow("unexpected or missing fields");
  });
});

describe("M12 Linux evidence validation", () => {
  const identity = {digest: "d".repeat(64), package: "agent-commons@0.5.0-alpha.3"};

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
  const current = {digest: "c".repeat(64), package: "agent-commons@0.5.0-alpha.3"};
  const baseline = {digest: "b".repeat(64), package: "agent-commons@0.5.0-alpha.2"};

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
