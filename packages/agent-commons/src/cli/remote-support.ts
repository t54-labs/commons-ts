import {createRelayClient} from "../client/index.js";
import type {
  CommonsEnvironment,
  IdentityProfileStore,
  RemoteConfigStore,
  ScopeManager,
  CommonsPaths,
} from "../config/index.js";
import {CliUsageError} from "./argv.js";

export interface RemoteCommandContext {
  cwd: string;
  environment: CommonsEnvironment;
  identity: IdentityProfileStore;
  remotes: RemoteConfigStore;
  scope: ScopeManager;
  version: string;
  paths: CommonsPaths;
}

export interface RemoteCommandResult {
  value: unknown;
  exitCode: number;
}

export function remoteUsage(parts: readonly string[], options = ""): string {
  return `usage: commons ${parts.join(" ")}${options ? ` ${options}` : ""}`;
}

export function remoteCommand(
  argv: readonly string[],
  choices: readonly string[],
  destination: string,
  commandUsage: string,
): {command: string; rest: readonly string[]} {
  const selected = argv[0];
  if (!selected) {
    throw new CliUsageError(`the following arguments are required: ${destination}`, commandUsage);
  }
  if (!choices.includes(selected)) {
    const rendered = choices.map((choice) => `'${choice}'`).join(", ");
    throw new CliUsageError(
      `argument ${destination}: invalid choice: '${selected}' (choose from ${rendered})`,
      commandUsage,
    );
  }
  return {command: selected, rest: argv.slice(1)};
}

export function remoteOption(
  options: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return options[name.replaceAll("-", "_")];
}

export function scopedProject(
  context: RemoteCommandContext,
  remote: string,
): string | undefined {
  const resolved = context.scope.resolve(context.cwd);
  if (
    resolved.mode === "remote" &&
    resolved.project &&
    (!resolved.remote || resolved.remote === remote)
  ) {
    return resolved.project;
  }
  return undefined;
}

export async function withRemoteClient<T>(
  context: RemoteCommandContext,
  remote: string,
  project: string | undefined,
  operation: (client: ReturnType<typeof createRelayClient>) => Promise<T>,
): Promise<T> {
  const client = createRelayClient({
    config: context.remotes,
    remote,
    ...(project === undefined ? {} : {project}),
    environment: context.environment,
    userAgent: `Commons/${context.version}`,
  });
  try {
    return await operation(client);
  } finally {
    await client.close();
  }
}
