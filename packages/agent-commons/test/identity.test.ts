import {readFileSync} from "node:fs";
import {describe, expect, it} from "vitest";
import {
  IdentityError,
  handleHasUserPrefix,
  normalizeAgentHandle,
  profileFromName,
  qualifyHandle,
  qualifyName,
  userSlug,
} from "../src/core/index.js";

interface GoldenFixture {
  profiles: Array<{input: string; name: string; slug: string}>;
  qualified: Array<{
    profile: string;
    proposed: string | null;
    normalizedHandle: string;
    handle: string;
    name: string;
    hasPrefix: boolean;
  }>;
  invalid: Array<{
    input: string;
    message: string;
    code: string;
    source: string;
    remediation: string;
    details: Record<string, unknown>;
  }>;
}

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../compatibility/fixtures/identity/golden.json", import.meta.url),
    "utf8",
  ),
) as GoldenFixture;

describe("human and Agent identity", () => {
  it.each(fixture.profiles)("matches the Python profile for $input", (golden) => {
    expect(profileFromName(golden.input)).toEqual({
      configured: true,
      name: golden.name,
      slug: golden.slug,
      source: "config",
    });
    expect(userSlug(golden.input)).toBe(golden.slug);
  });

  it.each(fixture.qualified)("qualifies Agent identity for $proposed", (golden) => {
    const profile = profileFromName(golden.profile);
    const handle = qualifyHandle(profile, golden.proposed);

    expect(normalizeAgentHandle(golden.proposed)).toBe(golden.normalizedHandle);
    expect(handle).toBe(golden.handle);
    expect(qualifyName(profile, golden.proposed)).toBe(golden.name);
    expect(handleHasUserPrefix(handle, profile.slug)).toBe(golden.hasPrefix);
  });

  it.each(fixture.invalid)("preserves the stable error for invalid input", (golden) => {
    try {
      userSlug(golden.input);
      throw new Error("expected IdentityError");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(IdentityError);
      expect(error).toMatchObject({
        message: golden.message,
        code: golden.code,
        source: golden.source,
        remediation: golden.remediation,
        details: golden.details,
      });
    }
  });

  it("enforces Python-compatible maximum output lengths", () => {
    const profile = profileFromName("Sergio Chan");
    const proposed = `Long-${"x".repeat(80)}`;
    expect(qualifyHandle(profile, proposed)).toHaveLength(48);
    expect(qualifyName(profile, proposed)).toHaveLength(96);
  });
});
