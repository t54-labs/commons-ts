import {describe, expect, it} from "vitest";
import {containsPrivateEvidence} from "../src/create-adopter-evidence.ts";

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
});
