import {describe, expect, it} from "vitest";
import {redactSecrets} from "../src/core/index.js";

describe("Python-compatible local message redaction", () => {
  it("redacts supported credential shapes before persistence", () => {
    expect(
      redactSecrets(
        "sk-abcdefghijklmnop API-Key : value123 token=abc secret:xyz password = pass AKIA1234567890ABCDEF",
      ),
    ).toEqual({
      value:
        "[REDACTED] API-Key=[REDACTED] token=[REDACTED] secret=[REDACTED] password=[REDACTED] [REDACTED]",
      redacted: true,
    });
  });

  it("leaves ordinary coordination text unchanged", () => {
    expect(redactSecrets("Deploy commit abc123 after the lease is released.")).toEqual({
      value: "Deploy commit abc123 after the lease is released.",
      redacted: false,
    });
  });
});
