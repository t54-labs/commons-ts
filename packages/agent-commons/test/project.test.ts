import {describe, expect, it} from "vitest";
import {normalizeProjectKey, trimProjectId} from "../src/core/project.js";

describe("Project identifier compatibility", () => {
  it("matches Python 3.14 whitespace, separator, and full case-fold behavior", () => {
    expect(normalizeProjectKey("  Commons___Team---API  ")).toBe("commons-team-api");
    expect(normalizeProjectKey("Straße Team")).toBe(normalizeProjectKey("STRASSE_TEAM"));

    for (const whitespace of ["\u001C", "\u001D", "\u001E", "\u001F", "\u0085"]) {
      expect(normalizeProjectKey(`Commons${whitespace}Team`)).toBe("commons-team");
      expect(trimProjectId(`${whitespace}commons-team${whitespace}`)).toBe("commons-team");
    }
  });

  it("does not treat JavaScript-only U+FEFF as Python whitespace", () => {
    expect(normalizeProjectKey("Commons\uFEFFTeam")).toBe("commons\uFEFFteam");
    expect(normalizeProjectKey("commons-team")).not.toBe(normalizeProjectKey("Commons\uFEFFTeam"));
    expect(trimProjectId("\uFEFFcommons-team\uFEFF")).toBe("\uFEFFcommons-team\uFEFF");
  });

  it("does not apply Unicode 17 case-fold mappings absent from Python 3.14 Unicode 16", () => {
    const unicode17Pairs: Array<[number, number]> = [
      [0xA7CE, 0xA7CF],
      [0xA7D2, 0xA7D3],
      [0xA7D4, 0xA7D5],
      ...Array.from({length: 25}, (_, index): [number, number] => [
        0x16EA0 + index,
        0x16EBB + index,
      ]),
    ];

    expect(unicode17Pairs).toHaveLength(28);
    for (const [uppercase, lowercase] of unicode17Pairs) {
      const upperKey = normalizeProjectKey(`project-${String.fromCodePoint(uppercase)}`);
      const lowerKey = normalizeProjectKey(`project-${String.fromCodePoint(lowercase)}`);
      expect(upperKey).not.toBe(lowerKey);
      expect(upperKey).toBe(`project-${String.fromCodePoint(uppercase)}`);
    }
  });
});
