import {describe, expect, it} from "vitest";
import {CommonsError, PolicyDenied} from "../src/contracts/index.js";
import {IdentityError} from "../src/core/index.js";

describe("stable Commons errors", () => {
  it("carries machine-readable source, code, details, and remediation", () => {
    const error = new CommonsError("fixture failure", {
      code: "fixture_error",
      source: "commons-relay",
      details: {field: "project_id"},
      remediation: "Supply a project ID.",
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: "CommonsError",
      message: "fixture failure",
      code: "fixture_error",
      source: "commons-relay",
      details: {field: "project_id"},
      remediation: "Supply a project ID.",
    });
  });

  it("provides conservative defaults and remains the base for identity failures", () => {
    const error = new CommonsError("fixture failure");
    expect(error).toMatchObject({
      code: "commons_error",
      source: "commons-cli",
      details: {},
      remediation: undefined,
    });

    expect(
      new IdentityError("identity failure", {code: "identity_error"}),
    ).toBeInstanceOf(CommonsError);
  });

  it("classifies local policy denials independently from CLI and Relay failures", () => {
    const error = new PolicyDenied("lease conflict", {lease_id: "lease_fixture"});
    expect(error).toBeInstanceOf(CommonsError);
    expect(error).toMatchObject({
      name: "PolicyDenied",
      code: "policy_denied",
      source: "commons-policy",
      details: {lease_id: "lease_fixture"},
    });
  });
});
