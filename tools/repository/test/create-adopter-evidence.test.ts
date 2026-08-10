import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe, expect, it} from "vitest";
import {
  containsPrivateEvidence,
  readEvidenceReport,
  validateMacosAcceptance,
  validateSelfHostingAcceptance,
} from "../src/create-adopter-evidence.ts";

describe("M12 adopter evidence privacy", () => {
  it("rejects local homes, temporary paths, tokens, and private keys", () => {
    expect(containsPrivateEvidence("/Users/example/work")).toBe(true);
    expect(containsPrivateEvidence("/home/example/.commons")).toBe(true);
    expect(containsPrivateEvidence("/private/tmp/candidate")).toBe(true);
    expect(containsPrivateEvidence("COMMONS_RELAY_TOKEN=secret")).toBe(true);
    expect(containsPrivateEvidence(["-----BEGIN", "PRIVATE KEY-----"].join(" "))).toBe(true);
  });

  it("accepts package, image, platform, and synthetic workflow evidence", () => {
    expect(containsPrivateEvidence(JSON.stringify({
      package: "agent-commons@0.5.0-alpha.1",
      image: "sha256:abc",
      platform: "linux",
      project: "m12-clean-room",
    }))).toBe(false);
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
