import {CliUsageError} from "./argv.js";

export interface LocalCommandResult {
  value: unknown;
  exitCode: number;
}

export function localUsage(parts: readonly string[], options = ""): string {
  return `usage: commons ${parts.join(" ")}${options ? ` ${options}` : ""}`;
}

export function localCommand(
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

export function localPositional(
  argv: readonly string[],
  destination: string,
  usage: string,
): {value: string; rest: readonly string[]} {
  const value = argv[0];
  if (!value || value.startsWith("--")) {
    throw new CliUsageError(`the following arguments are required: ${destination}`, usage);
  }
  return {value, rest: argv.slice(1)};
}
