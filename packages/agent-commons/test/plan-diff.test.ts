import {describe, expect, it} from "vitest";
import {renderPlanDiff} from "../src/core/index.js";

describe("Python-compatible plan diff", () => {
  it("returns an empty string for identical plan text", () => {
    expect(
      renderPlanDiff({
        taskId: "task_demo",
        from: {version: 1, summary: "Same", body: "alpha\nbeta\n"},
        to: {version: 2, summary: "Same", body: "alpha\nbeta\n"},
      }),
    ).toBe("");
  });

  it("matches the frozen Python replacement vector", () => {
    expect(
      renderPlanDiff({
        taskId: "task_demo",
        from: {version: 1, summary: "First", body: "alpha\nbeta\ngamma\n"},
        to: {version: 2, summary: "Second", body: "alpha\nbeta changed\ngamma\n"},
      }),
    ).toBe(
      "--- task_demo@v1\n" +
        "+++ task_demo@v2\n" +
        "@@ -1,4 +1,4 @@\n" +
        "-summary: First\n" +
        "+summary: Second\n" +
        " alpha\n" +
        "-beta\n" +
        "+beta changed\n" +
        " gamma\n",
    );
  });

  it("matches Python three-line context hunk boundaries", () => {
    expect(
      renderPlanDiff({
        taskId: "task_demo",
        from: {version: 2, summary: "Second", body: "one\ntwo\nthree\nfour\nfive\nsix\nseven\n"},
        to: {version: 3, summary: "Second", body: "one\ntwo\nthree\nfour\ninserted\nfive\nsix\nseven\n"},
      }),
    ).toBe(
      "--- task_demo@v2\n" +
        "+++ task_demo@v3\n" +
        "@@ -3,6 +3,7 @@\n" +
        " two\n" +
        " three\n" +
        " four\n" +
        "+inserted\n" +
        " five\n" +
        " six\n" +
        " seven\n",
    );
  });

  it("does not invent missing-newline marker lines", () => {
    expect(
      renderPlanDiff({
        taskId: "task_demo",
        from: {version: 3, summary: null, body: "tail without newline"},
        to: {version: 4, summary: null, body: "changed without newline"},
      }),
    ).toBe(
      "--- task_demo@v3\n" +
        "+++ task_demo@v4\n" +
        "@@ -1,2 +1,2 @@\n" +
        " summary: \n" +
        "-tail without newline+changed without newline",
    );
  });
});
