import {describe, expect, it} from "vitest";
import {
  advanceCollectionPage,
  retreatCollectionPage,
} from "./useProjectCollection";

describe("project collection pagination", () => {
  it("retains the first-page sentinel while advancing without mutating history", () => {
    const history: Array<string | null> = [];

    expect(advanceCollectionPage("project:agents", null, history, "cursor-2")).toEqual({
      key: "project:agents",
      cursor: "cursor-2",
      history: [null],
    });
    expect(history).toEqual([]);
  });

  it("returns to the most recent cursor and removes exactly one history entry", () => {
    const history = [null, "cursor-2"];

    expect(retreatCollectionPage("project:agents", history)).toEqual({
      key: "project:agents",
      cursor: "cursor-2",
      history: [null],
    });
    expect(history).toEqual([null, "cursor-2"]);
    expect(retreatCollectionPage("project:agents", [])).toBeNull();
  });
});
