import type Database from "better-sqlite3";

export interface MigrationStatementBoundary {
  store: string;
  ordinal: number;
  label: string;
}

export type MigrationFaultInjector = (boundary: MigrationStatementBoundary) => void;

export interface MigrationStatementRunner {
  execScript(label: string, script: string): void;
  run<T>(label: string, statement: () => T): T;
}

export interface SqliteSchemaObject {
  name: string;
  type: "index" | "table" | "trigger";
}

export function sqliteSchemaObjectsPresent(
  database: Database.Database,
  objects: readonly SqliteSchemaObject[],
): boolean {
  if (objects.length === 0) return true;
  const rows = database
    .prepare(
      `SELECT type, name FROM sqlite_master
       WHERE name IN (${objects.map(() => "?").join(", ")})`,
    )
    .all(...objects.map((object) => object.name)) as SqliteSchemaObject[];
  const observed = new Set(rows.map((row) => `${row.type}\0${row.name}`));
  return objects.every((object) => observed.has(`${object.type}\0${object.name}`));
}

function sqlWordCharacter(character: string): boolean {
  return /^[A-Za-z0-9_]$/u.test(character);
}

export function splitSqlStatements(script: string): string[] {
  const statements: string[] = [];
  let current = "";
  let word = "";
  let quote: "'" | '"' | "`" | "]" | null = null;
  let lineComment = false;
  let blockComment = false;
  let createSeen = false;
  let triggerStatement = false;
  let triggerDepth = 0;
  let hasSql = false;

  const resetStatement = (): void => {
    current = "";
    word = "";
    createSeen = false;
    triggerStatement = false;
    triggerDepth = 0;
    hasSql = false;
  };

  const acceptWord = (): void => {
    if (!word) return;
    const keyword = word.toUpperCase();
    hasSql = true;
    if (!triggerStatement) {
      if (keyword === "CREATE") createSeen = true;
      else if (createSeen && keyword === "TRIGGER") triggerStatement = true;
      else if (
        createSeen
        && !["TEMP", "TEMPORARY", "IF", "NOT", "EXISTS"].includes(keyword)
      ) {
        createSeen = false;
      }
    } else if (keyword === "BEGIN" || keyword === "CASE") {
      triggerDepth += 1;
    } else if (keyword === "END") {
      triggerDepth = Math.max(0, triggerDepth - 1);
    }
    word = "";
  };

  const finishStatement = (): void => {
    acceptWord();
    const statement = current.trim();
    if (hasSql && statement) statements.push(statement);
    resetStatement();
  };

  for (let index = 0; index < script.length; index += 1) {
    const character = script[index]!;
    const next = script[index + 1];
    current += character;

    if (lineComment) {
      if (character === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === "*" && next === "/") {
        current += next;
        index += 1;
        blockComment = false;
      }
      continue;
    }
    if (quote !== null) {
      hasSql = true;
      if (quote === "]") {
        if (character === "]") {
          if (next === "]") {
            current += next;
            index += 1;
          } else {
            quote = null;
          }
        }
        continue;
      }
      if (character === quote) {
        if (next === quote) {
          current += next;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (character === "-" && next === "-") {
      acceptWord();
      current += next;
      index += 1;
      lineComment = true;
      continue;
    }
    if (character === "/" && next === "*") {
      acceptWord();
      current += next;
      index += 1;
      blockComment = true;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      acceptWord();
      quote = character;
      hasSql = true;
      continue;
    }
    if (character === "[") {
      acceptWord();
      quote = "]";
      hasSql = true;
      continue;
    }
    if (sqlWordCharacter(character)) {
      word += character;
      continue;
    }

    acceptWord();
    if (character === ";" && (!triggerStatement || triggerDepth === 0)) {
      finishStatement();
    }
  }
  finishStatement();
  return statements;
}

export function createMigrationStatementRunner(options: {
  database: Database.Database;
  store: string;
  faultInjector?: MigrationFaultInjector | undefined;
}): MigrationStatementRunner {
  let ordinal = 0;
  const afterStatement = (label: string): void => {
    ordinal += 1;
    options.faultInjector?.({store: options.store, ordinal, label});
  };
  return {
    execScript: (label, script) => {
      const statements = splitSqlStatements(script);
      for (const [index, statement] of statements.entries()) {
        options.database.exec(statement);
        afterStatement(`${label}.statement-${String(index + 1).padStart(2, "0")}`);
      }
    },
    run: (label, statement) => {
      const result = statement();
      afterStatement(label);
      return result;
    },
  };
}
