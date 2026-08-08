import {describe, expect, it} from "vitest";
import {
  commandManifest,
  topLevelCommands,
  typeScriptCommandManifest,
} from "../src/cli/manifest.js";

describe("frozen Python CLI command manifest", () => {
  it("contains every canonical leaf command and alias from Python 0.4", () => {
    expect(commandManifest.schemaVersion).toBe(1);
    expect(commandManifest.source).toEqual({
      cliSha256: "a42972e16da1713fc0169655a572220734982efb8e2dda2273df8113e4605057",
      distribution: "agent-commons==0.4.0",
      commit: "88fafd0063ecfb66eb8230ffeafa5cbefa2df353",
      parser: "commons.cli.build_parser",
    });
    expect(commandManifest.rows).toHaveLength(95);

    const canonicalPaths = commandManifest.rows.map((row) => row.path.join(" "));
    expect(new Set(canonicalPaths).size).toBe(canonicalPaths.length);
    expect([...new Set(commandManifest.rows.map((row) => row.path[0]))]).toEqual(
      topLevelCommands.filter((command) => command !== "runtime"),
    );
    expect(
      commandManifest.rows.find((row) => row.path.join(" ") === "remote msg get"),
    ).toMatchObject({aliases: ["read"]});
  });

  it("records every parser argument, default, and fixed TypeScript extension", () => {
    for (const row of commandManifest.rows) {
      expect(row.path.length).toBeGreaterThan(0);
      expect(row.arguments[0]).toMatchObject({
        dest: "json",
        flags: ["--json"],
        kind: "storetrue",
        default: false,
      });
      const destinations = row.arguments.map((argument) => argument.dest);
      expect(new Set(destinations).size, row.path.join(" ")).toBe(destinations.length);
      for (const argument of row.arguments) {
        if (argument.flags.length === 0) {
          expect(argument.required, `${row.path.join(" ")} ${argument.dest}`).toBe(
            argument.nargs !== "?",
          );
        } else {
          expect(argument.flags.every((flag) => flag.startsWith("--"))).toBe(true);
        }
      }
    }

    expect(commandManifest.extensions).toEqual([
      {
        path: ["install-skill"],
        kind: "additional_choices",
        dest: "target",
        values: ["claude-code", "cline", "all"],
        decision: "ADR 0016",
      },
      {
        path: ["remote", "add"],
        kind: "additional_arguments",
        arguments: [
          {
            choices: null,
            default: null,
            dest: "console_token_env",
            flags: ["--console-token-env"],
            kind: "store",
            nargs: null,
            required: false,
            type: null,
          },
          {
            choices: null,
            default: null,
            dest: "console_token_file",
            flags: ["--console-token-file"],
            kind: "store",
            nargs: null,
            required: false,
            type: null,
          },
        ],
        decision: "ADR 0006",
      },
      {
        path: ["remote", "agent", "register"],
        kind: "effective_default",
        dest: "runtime",
        value: "explicit > COMMONS_AGENT_RUNTIME > custom",
        decision: "ADR 0018",
      },
      {
        path: ["agent", "register"],
        kind: "effective_default",
        dest: "runtime",
        value: "explicit > COMMONS_AGENT_RUNTIME > custom",
        decision: "ADR 0018",
      },
      {
        path: ["msg", "inbox"],
        kind: "additional_arguments",
        arguments: expect.arrayContaining([
          expect.objectContaining({dest: "unread_only", flags: ["--unread-only"]}),
          expect.objectContaining({dest: "limit", default: 50, type: "int"}),
          expect.objectContaining({dest: "cursor", flags: ["--cursor"]}),
          expect.objectContaining({dest: "before", flags: ["--before"]}),
          expect.objectContaining({dest: "envelope", flags: ["--envelope"]}),
        ]),
        decision: "ADR 0008",
      },
      {
        path: ["inbox"],
        kind: "additional_arguments",
        arguments: expect.arrayContaining([
          expect.objectContaining({dest: "unread_only", flags: ["--unread-only"]}),
          expect.objectContaining({dest: "limit", default: 50, type: "int"}),
          expect.objectContaining({dest: "cursor", flags: ["--cursor"]}),
          expect.objectContaining({dest: "before", flags: ["--before"]}),
          expect.objectContaining({dest: "envelope", flags: ["--envelope"]}),
        ]),
        decision: "ADR 0008",
      },
      {
        path: ["msg", "ack"],
        kind: "additional_arguments",
        arguments: [expect.objectContaining({dest: "agent", flags: ["--agent"]})],
        decision: "ADR 0008",
      },
      {
        path: ["msg", "get"],
        kind: "additional_leaf",
        cloneOf: ["msg", "read"],
        decision: "ADR 0008",
      },
      {
        path: ["test", "e2e"],
        kind: "additional_flag",
        dest: "isolated",
        flag: "--isolated",
        decision: "ADR 0019",
      },
      {
        path: ["test", "e2e"],
        kind: "additional_flag",
        dest: "strict",
        flag: "--strict",
        decision: "ADR 0019",
      },
      {
        path: ["doctor"],
        kind: "additional_flag",
        dest: "strict",
        flag: "--strict",
        decision: "ADR 0023",
      },
    ]);
  });

  it("records ADR-approved TypeScript-only leaves separately", () => {
    expect(typeScriptCommandManifest).toMatchObject({
      schemaVersion: 1,
      decision: "ADR 0020 and ADR 0026",
    });
    expect(typeScriptCommandManifest.rows.map((row) => row.path.join(" "))).toEqual([
      "remote subscribe add",
      "remote subscribe list",
      "remote subscribe remove",
      "remote subscribe status",
      "runtime install",
      "runtime status",
      "runtime uninstall",
      "runtime hook",
    ]);
    for (const row of typeScriptCommandManifest.rows) {
      expect(row.arguments[0]).toMatchObject({
        dest: "json",
        flags: ["--json"],
        kind: "storetrue",
        default: false,
      });
      const destinations = row.arguments.map((argument) => argument.dest);
      expect(new Set(destinations).size, row.path.join(" ")).toBe(destinations.length);
    }
    for (const row of typeScriptCommandManifest.rows.filter(
      (candidate) => candidate.path[0] === "runtime",
    )) {
      expect(row.arguments.find((argument) => argument.dest === "target")?.choices)
        .toEqual(["codex", "claude-code", "cline"]);
    }
  });
});
