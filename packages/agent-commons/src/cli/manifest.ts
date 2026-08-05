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
] as const;

export type TopLevelCommand = (typeof topLevelCommands)[number];

export function isTopLevelCommand(value: string): value is TopLevelCommand {
  return (topLevelCommands as readonly string[]).includes(value);
}

export function topLevelUsage(): string {
  return `usage: commons [-h] [--json] {${topLevelCommands.join(",")}} ...`;
}
