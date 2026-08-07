import type {CliArgumentManifest, CliCommandManifestRow} from "./manifest.js";
import {
  commandManifest,
  topLevelCommands,
  topLevelUsage,
  typeScriptCommandManifest,
} from "./manifest.js";
import {CliUsageError, parseFloatOption, parseIntegerOption} from "./argv.js";

export interface EffectiveCommandSpelling {
  path: string[];
  canonicalPath: string[];
  row: CliCommandManifestRow;
}

function cloneArgument(argument: CliArgumentManifest): CliArgumentManifest {
  return {
    ...argument,
    flags: [...argument.flags],
    choices: argument.choices === null ? null : [...argument.choices],
  };
}

function cloneRow(row: CliCommandManifestRow): CliCommandManifestRow {
  return {
    path: [...row.path],
    aliases: [...row.aliases],
    arguments: row.arguments.map(cloneArgument),
    parserDefaults: {...row.parserDefaults},
  };
}

export function effectiveCommandRows(): CliCommandManifestRow[] {
  const rows = [...commandManifest.rows, ...typeScriptCommandManifest.rows].map(cloneRow);
  const rowFor = (path: readonly string[]): CliCommandManifestRow => {
    const row = rows.find((candidate) => candidate.path.join("\0") === path.join("\0"));
    if (!row) throw new Error(`CLI manifest extension references an unknown path: ${path.join(" ")}`);
    return row;
  };

  for (const extension of commandManifest.extensions) {
    if (extension.kind === "additional_leaf") {
      const clone = cloneRow(rowFor(extension.cloneOf));
      clone.path = [...extension.path];
      clone.aliases = [];
      rows.push(clone);
      continue;
    }
    const row = rowFor(extension.path);
    if (extension.kind === "additional_choices") {
      const argument = row.arguments.find((candidate) => candidate.dest === extension.dest);
      if (!argument) {
        throw new Error(
          `CLI manifest extension references an unknown argument: ${extension.path.join(" ")} ${extension.dest}`,
        );
      }
      argument.choices = [...(argument.choices ?? []), ...extension.values];
      continue;
    }
    if (extension.kind === "additional_arguments") {
      row.arguments.push(...extension.arguments.map(cloneArgument));
      continue;
    }
    if (extension.kind === "additional_flag") {
      row.arguments.push({
        choices: null,
        default: false,
        dest: extension.dest,
        flags: [extension.flag],
        kind: "storetrue",
        nargs: 0,
        required: false,
        type: null,
      });
      continue;
    }
    const argument = row.arguments.find((candidate) => candidate.dest === extension.dest);
    if (!argument) {
      throw new Error(
        `CLI manifest extension references an unknown default: ${extension.path.join(" ")} ${extension.dest}`,
      );
    }
    argument.default = extension.value;
  }
  return rows;
}

export function effectiveCommandSpellings(): EffectiveCommandSpelling[] {
  return effectiveCommandRows().flatMap((row) => {
    const canonical = {path: [...row.path], canonicalPath: [...row.path], row};
    const aliases = row.aliases.map((alias) => ({
      path: [...row.path.slice(0, -1), alias],
      canonicalPath: [...row.path],
      row,
    }));
    return [canonical, ...aliases];
  });
}

function optionMetavar(argument: CliArgumentManifest): string {
  if (argument.choices !== null) return `{${argument.choices.join(",")}}`;
  return argument.dest.toUpperCase();
}

function usageToken(argument: CliArgumentManifest): string {
  if (argument.flags.length === 0) {
    if (argument.nargs === "?") return `[${argument.dest}]`;
    if (argument.nargs === "REMAINDER") return `[${argument.dest} ...]`;
    return argument.dest;
  }
  const flag = argument.flags[0] ?? `--${argument.dest.replaceAll("_", "-")}`;
  const token = argument.kind === "storetrue" ? flag : `${flag} ${optionMetavar(argument)}`;
  return argument.required ? token : `[${token}]`;
}

function argumentLabel(argument: CliArgumentManifest): string {
  if (argument.flags.length === 0) return argument.dest;
  const flags = argument.flags.join(", ");
  return argument.kind === "storetrue" ? flags : `${flags} ${optionMetavar(argument)}`;
}

function leafUsage(path: readonly string[], row: CliCommandManifestRow): string {
  const argumentsWithoutGlobalJson = row.arguments.filter((argument) => argument.dest !== "json");
  const usageArguments = argumentsWithoutGlobalJson.map(usageToken);
  return `usage: commons ${path.join(" ")} [-h]${usageArguments.length ? ` ${usageArguments.join(" ")}` : ""}`;
}

function renderLeafHelp(path: readonly string[], row: CliCommandManifestRow): string {
  const argumentsWithoutGlobalJson = row.arguments.filter((argument) => argument.dest !== "json");
  const lines = [
    leafUsage(path, row),
    "",
  ];
  const positionals = argumentsWithoutGlobalJson.filter((argument) => argument.flags.length === 0);
  if (positionals.length > 0) {
    lines.push("positional arguments:");
    for (const argument of positionals) lines.push(`  ${argumentLabel(argument)}`);
    lines.push("");
  }
  lines.push("options:", "  -h, --help  show this help message and exit");
  for (const argument of argumentsWithoutGlobalJson.filter(
    (candidate) => candidate.flags.length > 0,
  )) {
    lines.push(`  ${argumentLabel(argument)}`);
  }
  return `${lines.join("\n")}\n`;
}

function childCommands(path: readonly string[], spellings: readonly EffectiveCommandSpelling[]): string[] {
  const children: string[] = [];
  for (const spelling of spellings) {
    if (
      spelling.path.length <= path.length ||
      !path.every((part, index) => spelling.path[index] === part)
    ) {
      continue;
    }
    const child = spelling.path[path.length];
    if (child !== undefined && !children.includes(child)) children.push(child);
  }
  return children;
}

function renderGroupHelp(path: readonly string[], children: readonly string[]): string {
  const choices = `{${children.join(",")}}`;
  return [
    `usage: commons ${path.join(" ")} [-h] ${choices} ...`,
    "",
    "positional arguments:",
    `  ${choices}`,
    "",
    "options:",
    "  -h, --help  show this help message and exit",
    "",
  ].join("\n");
}

function renderRootHelp(): string {
  const choices = `{${topLevelCommands.join(",")}}`;
  return [
    topLevelUsage(),
    "",
    "positional arguments:",
    `  ${choices}`,
    "",
    "options:",
    "  -h, --help  show this help message and exit",
    "  --json      emit JSON output",
    "",
  ].join("\n");
}

function isPathPrefix(prefix: readonly string[], value: readonly string[]): boolean {
  return prefix.length <= value.length && prefix.every((part, index) => value[index] === part);
}

function resolveManifestOption(
  inputFlag: string,
  options: ReadonlyMap<string, CliArgumentManifest>,
  usage: string,
): readonly [string, CliArgumentManifest] | undefined {
  const exact = options.get(inputFlag);
  if (exact !== undefined) return [inputFlag, exact];
  const prefixMatches = [...options.entries()].filter(([candidate]) =>
    candidate.startsWith(inputFlag),
  );
  if (prefixMatches.length > 1) {
    throw new CliUsageError(
      `ambiguous option: ${inputFlag} could match ${prefixMatches.map(([flag]) => flag).join(", ")}`,
      usage,
    );
  }
  return prefixMatches[0];
}

function startsRemainder(
  row: CliCommandManifestRow,
  argumentsBeforeHelp: readonly string[],
  usage: string,
): boolean {
  if (!row.arguments.some((argument) => argument.nargs === "REMAINDER")) return false;
  const options = new Map(
    row.arguments.flatMap((argument) => argument.flags.map((flag) => [flag, argument] as const)),
  );
  for (let index = 0; index < argumentsBeforeHelp.length; index += 1) {
    const token = argumentsBeforeHelp[index];
    if (token === undefined) continue;
    if (token === "--") return index + 1 < argumentsBeforeHelp.length;
    if (!token.startsWith("-")) return true;
    const equalsIndex = token.indexOf("=");
    const inputFlag = equalsIndex < 0 ? token : token.slice(0, equalsIndex);
    const resolved = resolveManifestOption(inputFlag, options, usage);
    if (resolved && resolved[1].kind !== "storetrue" && equalsIndex < 0) index += 1;
  }
  return false;
}

function validateManifestValue(
  argument: CliArgumentManifest,
  value: string,
  flag: string,
  usage: string,
): void {
  if (argument.choices !== null && !argument.choices.includes(value)) {
    const choices = argument.choices.map((choice) => `'${String(choice)}'`).join(", ");
    throw new CliUsageError(
      `argument ${flag}: invalid choice: '${value}' (choose from ${choices})`,
      usage,
    );
  }
  if (argument.type === "int") parseIntegerOption(value, flag, usage);
  if (argument.type === "float") parseFloatOption(value, flag, usage);
}

function validateRecognizedOptionsBeforeHelp(
  row: CliCommandManifestRow,
  argumentsBeforeHelp: readonly string[],
  usage: string,
): void {
  const options = new Map(
    row.arguments.flatMap((argument) => argument.flags.map((flag) => [flag, argument] as const)),
  );
  for (let index = 0; index < argumentsBeforeHelp.length; index += 1) {
    const token = argumentsBeforeHelp[index];
    if (token === undefined || !token.startsWith("--")) continue;
    const equalsIndex = token.indexOf("=");
    const inputFlag = equalsIndex < 0 ? token : token.slice(0, equalsIndex);
    const resolved = resolveManifestOption(inputFlag, options, usage);
    if (!resolved) continue;
    const [flag, option] = resolved;

    if (option.kind === "storetrue") {
      if (equalsIndex >= 0) {
        throw new CliUsageError(
          `argument ${flag}: ignored explicit argument '${token.slice(equalsIndex + 1)}'`,
          usage,
        );
      }
      continue;
    }

    let value: string | undefined;
    if (equalsIndex >= 0) {
      value = token.slice(equalsIndex + 1);
    } else {
      value = argumentsBeforeHelp[index + 1];
      const negativeNumber = value === undefined ? false : /^-(?:\d+|\d*\.\d+)$/u.test(value);
      if (
        value === undefined ||
        (value !== "-" && value.startsWith("-") && !negativeNumber)
      ) {
        throw new CliUsageError(`argument ${flag}: expected one argument`, usage);
      }
      index += 1;
    }
    validateManifestValue(option, value, flag, usage);
  }
}

function normalizeLeafArguments(
  row: CliCommandManifestRow,
  argv: readonly string[],
  usage: string,
): string[] {
  const definitions = row.arguments.filter((argument) => argument.dest !== "json");
  const options = new Map(
    definitions.flatMap((argument) => argument.flags.map((flag) => [flag, argument] as const)),
  );
  const positionals = definitions.filter((argument) => argument.flags.length === 0);
  const positionalValues = positionals.map((): string[] => []);
  const optionValues: string[] = [];
  const present = new Set<string>();
  const unrecognized: string[] = [];
  let positionalIndex = 0;
  let positionalOnly = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (!positionalOnly && token === "--") {
      positionalOnly = true;
      if (positionals[positionalIndex]?.nargs === "REMAINDER") {
        positionalValues[positionalIndex]?.push("--", ...argv.slice(index + 1));
        present.add(positionals[positionalIndex]?.dest ?? "");
        break;
      }
      continue;
    }

    const positional = positionals[positionalIndex];
    if (!positionalOnly && token !== "-" && token.startsWith("-")) {
      const equalsIndex = token.indexOf("=");
      const inputFlag = equalsIndex < 0 ? token : token.slice(0, equalsIndex);
      const resolved = resolveManifestOption(inputFlag, options, usage);
      if (!resolved) {
        unrecognized.push(token);
        continue;
      }
      const [flag, argument] = resolved;
      if (argument.kind === "storetrue") {
        if (equalsIndex >= 0) {
          throw new CliUsageError(
            `argument ${flag}: ignored explicit argument '${token.slice(equalsIndex + 1)}'`,
            usage,
          );
        }
        present.add(argument.dest);
        optionValues.push(flag);
        continue;
      }

      let value: string | undefined;
      if (equalsIndex >= 0) {
        value = token.slice(equalsIndex + 1);
      } else {
        value = argv[index + 1];
        const negativeNumber = value === undefined ? false : /^-(?:\d+|\d*\.\d+)$/u.test(value);
        if (
          value === undefined ||
          (value !== "-" && value.startsWith("-") && !negativeNumber)
        ) {
          throw new CliUsageError(`argument ${flag}: expected one argument`, usage);
        }
        index += 1;
      }
      validateManifestValue(argument, value, flag, usage);
      present.add(argument.dest);
      optionValues.push(flag, value);
      continue;
    }

    if (!positional) {
      unrecognized.push(token);
      continue;
    }
    present.add(positional.dest);
    positionalValues[positionalIndex]?.push(token);
    if (positional.nargs === "REMAINDER") {
      positionalValues[positionalIndex]?.push(...argv.slice(index + 1));
      break;
    }
    positionalIndex += 1;
  }

  const missing = definitions
    .filter(
      (argument) =>
        argument.required && argument.nargs !== "REMAINDER" && !present.has(argument.dest),
    )
    .map((argument) => argument.flags[0] ?? argument.dest);
  if (missing.length > 0) {
    throw new CliUsageError(
      `the following arguments are required: ${missing.join(", ")}`,
      usage,
    );
  }
  if (unrecognized.length > 0) {
    throw new CliUsageError(`unrecognized arguments: ${unrecognized.join(" ")}`, usage);
  }
  return positionals.some((argument) => argument.nargs === "REMAINDER")
    ? [...optionValues, ...positionalValues.flat()]
    : [...positionalValues.flat(), ...optionValues];
}

export function normalizeManifestArgv(argv: readonly string[]): string[] {
  const leaf = effectiveCommandSpellings()
    .filter((candidate) => isPathPrefix(candidate.path, argv))
    .sort((left, right) => right.path.length - left.path.length)[0];
  if (!leaf) return [...argv];
  return [
    ...leaf.path,
    ...normalizeLeafArguments(
      leaf.row,
      argv.slice(leaf.path.length),
      leafUsage(leaf.canonicalPath, leaf.row),
    ),
  ];
}

function invalidCommand(path: readonly string[], selected: string, children: readonly string[]): never {
  const usage = path.length === 0
    ? topLevelUsage()
    : renderGroupHelp(path, children).split("\n", 1)[0] ?? topLevelUsage();
  const destination = path.length === 0 ? "cmd" : `${path.join("_")}_cmd`;
  const choices = children.map((choice) => `'${choice}'`).join(", ");
  throw new CliUsageError(
    `argument ${destination}: invalid choice: '${selected}' (choose from ${choices})`,
    usage,
  );
}

export function helpForArgv(argv: readonly string[]): string | null {
  const optionTerminator = argv.indexOf("--");
  const helpIndex = argv.findIndex(
    (value, index) =>
      (optionTerminator < 0 || index < optionTerminator) &&
      (value === "-h" || value === "--help"),
  );
  if (helpIndex < 0) return null;
  const beforeHelp = argv.slice(0, helpIndex);
  if (beforeHelp.length === 0) return renderRootHelp();

  const spellings = effectiveCommandSpellings();
  const leaf = spellings
    .filter((candidate) => isPathPrefix(candidate.path, beforeHelp))
    .sort((left, right) => right.path.length - left.path.length)[0];
  if (leaf) {
    const argumentsBeforeHelp = beforeHelp.slice(leaf.path.length);
    const usage = leafUsage(leaf.canonicalPath, leaf.row);
    if (startsRemainder(leaf.row, argumentsBeforeHelp, usage)) return null;
    validateRecognizedOptionsBeforeHelp(
      leaf.row,
      argumentsBeforeHelp,
      usage,
    );
    return renderLeafHelp(leaf.canonicalPath, leaf.row);
  }

  const children = childCommands(beforeHelp, spellings);
  if (children.length > 0) return renderGroupHelp(beforeHelp, children);

  for (let length = beforeHelp.length - 1; length >= 0; length -= 1) {
    const path = beforeHelp.slice(0, length);
    const groupChildren = childCommands(path, spellings);
    const selected = beforeHelp[length];
    if (groupChildren.length > 0 && selected !== undefined) {
      invalidCommand(path, selected, groupChildren);
    }
  }
  return null;
}
