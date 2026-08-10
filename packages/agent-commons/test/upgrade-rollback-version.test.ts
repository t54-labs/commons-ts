import {describe, expect, it} from "vitest";
import {compareCandidateVersions} from "../src/testing/upgrade-rollback-runner.js";

describe("TypeScript upgrade candidate ordering", () => {
  it("orders prerelease and stable versions without accepting equal candidates", () => {
    expect(compareCandidateVersions("0.5.0-alpha.0", "0.5.0-alpha.1")).toBeLessThan(0);
    expect(compareCandidateVersions("0.5.0-alpha.1", "0.5.0-beta.0")).toBeLessThan(0);
    expect(compareCandidateVersions("0.5.0-beta.1", "0.5.0")).toBeLessThan(0);
    expect(compareCandidateVersions("0.5.0", "0.5.0")).toBe(0);
    expect(compareCandidateVersions("1.0.0", "0.9.9")).toBeGreaterThan(0);
  });
});
