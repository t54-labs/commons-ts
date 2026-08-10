import {describe, expect, it} from "vitest";
import {
  containsPrivateEvidence,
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
});
