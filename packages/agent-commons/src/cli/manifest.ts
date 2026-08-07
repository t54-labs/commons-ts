import rawCommandManifest from "./command-manifest.json" with {type: "json"};
import rawTypeScriptCommandManifest from "./typescript-command-manifest.json" with {type: "json"};

export interface CliArgumentManifest {
  dest: string;
  flags: string[];
  kind: string;
  required: boolean;
  nargs: string | number | null;
  default: unknown;
  choices: unknown[] | null;
  type: string | null;
}

export interface CliCommandManifestRow {
  path: string[];
  aliases: string[];
  arguments: CliArgumentManifest[];
  parserDefaults: Record<string, unknown>;
}

export type CliManifestExtension =
  | {
      path: string[];
      kind: "additional_choices";
      dest: string;
      values: string[];
      decision: string;
    }
  | {
      path: string[];
      kind: "additional_arguments";
      arguments: CliArgumentManifest[];
      decision: string;
    }
  | {
      path: string[];
      kind: "additional_flag";
      dest: string;
      flag: string;
      decision: string;
    }
  | {
      path: string[];
      kind: "additional_leaf";
      cloneOf: string[];
      decision: string;
    }
  | {
      path: string[];
      kind: "effective_default";
      dest: string;
      value: string;
      decision: string;
    };

export interface CliCommandManifest {
  schemaVersion: number;
  source: {
    cliSha256: string;
    distribution: string;
    commit: string;
    parser: string;
  };
  capturedAt: string;
  rows: CliCommandManifestRow[];
  extensions: CliManifestExtension[];
}

export const commandManifest = rawCommandManifest as CliCommandManifest;

export const typeScriptCommandManifest = rawTypeScriptCommandManifest as {
  schemaVersion: number;
  decision: string;
  rows: CliCommandManifestRow[];
};

export const topLevelCommands = [
  "version",
  "init",
  "up",
  "doctor",
  "install-skill",
  "user",
  "scope",
  "status",
  "watch",
  "board",
  "daemon",
  "relay",
  "remote",
  "agent",
  "task",
  "plan",
  "msg",
  "inbox",
  "context",
  "lease",
  "resource",
  "artifact",
  "audit",
  "export",
  "run",
  "deploy",
  "db",
  "git",
  "browser",
  "server",
  "test",
  "runtime",
] as const;

export type TopLevelCommand = (typeof topLevelCommands)[number];

export function isTopLevelCommand(value: string): value is TopLevelCommand {
  return (topLevelCommands as readonly string[]).includes(value);
}

export function topLevelUsage(): string {
  return `usage: commons [-h] [--json] {${topLevelCommands.join(",")}} ...`;
}
