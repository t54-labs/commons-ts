export interface NormalizedArgv {
  argv: string[];
  jsonRequested: boolean;
}

export interface OptionDefinition {
  name: string;
  required?: boolean;
  choices?: readonly string[];
  flag?: boolean;
}

export class CliUsageError extends Error {
  readonly usage: string;

  constructor(message: string, usage: string) {
    super(message);
    this.name = "CliUsageError";
    this.usage = usage;
  }
}

export function normalizeArgv(raw: readonly string[]): NormalizedArgv {
  const argv: string[] = [];
  let jsonRequested = false;
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (item === undefined) continue;
    if (item === "--") {
      argv.push(item, ...raw.slice(index + 1));
      break;
    }
    if (item === "--json") {
      jsonRequested = true;
      continue;
    }
    argv.push(item);
  }
  return {argv, jsonRequested};
}

export function parseIntegerOption(
  value: string | undefined,
  name: string,
  usage: string,
  defaultValue?: number,
): number {
  const raw = value ?? (defaultValue === undefined ? "" : String(defaultValue));
  if (!/^[+-]?\d+$/u.test(raw.trim())) {
    throw new CliUsageError(`argument ${name}: invalid int value: '${raw}'`, usage);
  }
  const result = Number(raw);
  if (!Number.isSafeInteger(result)) {
    throw new CliUsageError(`argument ${name}: invalid int value: '${raw}'`, usage);
  }
  return result;
}

export function parseFloatOption(
  value: string | undefined,
  name: string,
  usage: string,
  defaultValue?: number,
): number {
  const raw = value ?? (defaultValue === undefined ? "" : String(defaultValue));
  const pythonFloat = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?|nan)$/iu;
  if (!pythonFloat.test(raw.trim())) {
    throw new CliUsageError(`argument ${name}: invalid float value: '${raw}'`, usage);
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.includes("nan")) return Number.NaN;
  if (normalized.includes("inf")) {
    return normalized.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  return Number(raw);
}

export function parseOptions(
  argv: readonly string[],
  definitions: readonly OptionDefinition[],
  usage: string,
): Record<string, string | undefined> {
  const options: Record<string, string | undefined> = {};
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));

  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === undefined) continue;
    if (!item.startsWith("--")) {
      throw new CliUsageError(`unrecognized arguments: ${item}`, usage);
    }
    const equalsIndex = item.indexOf("=");
    const name = equalsIndex === -1 ? item : item.slice(0, equalsIndex);
    const definition = byName.get(name);
    if (!definition) throw new CliUsageError(`unrecognized arguments: ${item}`, usage);

    if (definition.flag) {
      if (equalsIndex !== -1) {
        throw new CliUsageError(`argument ${name}: ignored explicit argument`, usage);
      }
      options[name.slice(2).replaceAll("-", "_")] = "true";
      continue;
    }

    let value: string | undefined;
    if (equalsIndex !== -1) {
      value = item.slice(equalsIndex + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new CliUsageError(`argument ${name}: expected one argument`, usage);
      }
      index += 1;
    }
    if (definition.choices && !definition.choices.includes(value)) {
      const choices = definition.choices.map((choice) => `'${choice}'`).join(", ");
      throw new CliUsageError(
        `argument ${name}: invalid choice: '${value}' (choose from ${choices})`,
        usage,
      );
    }
    options[name.slice(2).replaceAll("-", "_")] = value;
  }

  for (const definition of definitions) {
    const key = definition.name.slice(2).replaceAll("-", "_");
    if (definition.required && options[key] === undefined) {
      throw new CliUsageError(
        `the following arguments are required: ${definition.name}`,
        usage,
      );
    }
  }
  return options;
}
