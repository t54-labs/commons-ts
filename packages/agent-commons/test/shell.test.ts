import {describe, expect, it} from "vitest";
import {posixShellJoin, posixShellQuote} from "../src/core/index.js";

describe("POSIX shell rendering", () => {
  it("leaves safe arguments bare and quotes empty or untrusted arguments", () => {
    expect(posixShellQuote("deploy-slot:api/staging")).toBe("deploy-slot:api/staging");
    expect(posixShellQuote("")).toBe("''");
    expect(posixShellQuote("team's relay")).toBe(`'team'"'"'s relay'`);
    expect(
      posixShellJoin(["commons", "project name", "value;$(echo not-executed)"]),
    ).toBe("commons 'project name' 'value;$(echo not-executed)'");
  });
});
