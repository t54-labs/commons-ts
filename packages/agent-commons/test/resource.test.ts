import {describe, expect, it} from "vitest";
import {canonicalLocalResourceId, canonicalResourceId} from "../src/core/index.js";

describe("canonical resource identifiers", () => {
  it.each([
    ["DEPLOY-SLOT:Fixture//Staging/", "deploy-slot:fixture/staging"],
    ["path:Repo\\src/./Api.ts", "path:repo/src/api.ts"],
    ["ｄｅｐｌｏｙ－ｓｌｏｔ：Project/Staging", "deploy-slot:project/staging"],
  ])("normalizes %s", (input, expected) => {
    expect(canonicalResourceId(input)).toBe(expected);
  });

  it.each([
    ["missing-namespace", "resource id requires a namespace"],
    ["9bad:value", "invalid resource namespace"],
    ["path:repo/../secret", "resource target cannot contain parent traversal"],
    ["path:repo/has space", "invalid resource target"],
  ])("rejects %s", (input, expected) => {
    expect(() => canonicalResourceId(input)).toThrowError(
      expect.objectContaining({code: "invalid_resource_id", message: expected}),
    );
  });
});

describe("canonical local resource identifiers", () => {
  it("preserves the Python local alias contract", () => {
    expect(canonicalLocalResourceId(" Staging ")).toBe("staging");
    expect(canonicalLocalResourceId(" ENV:Fixture/Staging ")).toBe("env:fixture/staging");
    expect(() => canonicalLocalResourceId("   ")).toThrowError(
      expect.objectContaining({code: "invalid_resource_id"}),
    );
  });
});
