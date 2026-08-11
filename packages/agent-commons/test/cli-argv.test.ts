import {describe, expect, it} from "vitest";
import {CliUsageError, selectTopLevelCommand} from "../src/cli/argv.js";

const choices = ["version", "status"];
const usage = "usage: commons [-h] {version,status} ...";

function select(argv: readonly string[]) {
  return selectTopLevelCommand(argv, choices, "cmd", usage);
}

function usageError(argv: readonly string[]): CliUsageError {
  try {
    select(argv);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(CliUsageError);
    const usageError = error as CliUsageError;
    expect(usageError.usage).toBe(usage);
    return usageError;
  }
  throw new Error("expected selectTopLevelCommand to throw");
}

describe("top-level command selection", () => {
  it("matches argparse handling of a root option terminator", () => {
    expect(usageError(["--"]).message).toBe("the following arguments are required: cmd");
    expect(usageError(["--", "version"]).message).toContain(
      "argument cmd: invalid choice: '--'",
    );
    expect(usageError(["--", "does-not-exist"]).message).toContain(
      "argument cmd: invalid choice: '--'",
    );
  });

  it("preserves unknown-option handling before the command", () => {
    expect(usageError(["--unknown"]).message).toBe(
      "the following arguments are required: cmd",
    );
    expect(usageError(["--unknown", "version"]).message).toBe(
      "unrecognized arguments: --unknown",
    );
    expect(usageError(["--unknown", "does-not-exist"]).message).toContain(
      "argument cmd: invalid choice: 'does-not-exist'",
    );
  });

  it("selects valid commands and rejects positional negative numbers", () => {
    expect(select(["status", "--json"])).toEqual({
      kind: "command",
      command: "status",
      rest: ["--json"],
    });
    expect(usageError(["does-not-exist"]).message).toContain(
      "argument cmd: invalid choice: 'does-not-exist'",
    );
    expect(usageError(["-1"]).message).toContain("argument cmd: invalid choice: '-1'");
  });

  it("keeps help active before root positional parsing", () => {
    expect(select(["--unknown", "--help"])).toEqual({kind: "help"});
    expect(usageError(["--", "--help"]).message).toContain(
      "argument cmd: invalid choice: '--'",
    );
  });
});
