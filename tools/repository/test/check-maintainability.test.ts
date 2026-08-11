import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  checkMaintainability,
  createMaintainabilityBaseline,
  measureMaintainability,
  type MaintainabilityBaseline,
} from "../src/check-maintainability.ts";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-maintainability-test-"));
  temporaryDirectories.push(root);
  const initialized = spawnSync("git", ["init", "--quiet"], {cwd: root, encoding: "utf8"});
  if (initialized.status !== 0) throw new Error(initialized.stderr);
  return root;
}

function write(path: string, contents: string): void {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, contents, "utf8");
}

function baselinePath(root: string): string {
  return join(root, "maintainability-baseline.json");
}

function writeBaseline(root: string, baseline: MaintainabilityBaseline): void {
  write(baselinePath(root), `${JSON.stringify(baseline, null, 2)}\n`);
}

function currentBaseline(root: string): MaintainabilityBaseline {
  const measured = measureMaintainability(root);
  expect(measured.findings).toEqual([]);
  return createMaintainabilityBaseline(measured.metrics);
}

function longFunction(name: string, lines: number): string {
  return `export function ${name}(): number {\n  let value = 0;\n${"  value += 1;\n".repeat(lines - 4)}  return value;\n}\n`;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("maintainability ratchet", () => {
  it("accepts source below the review thresholds", () => {
    const root = temporaryRoot();
    write(join(root, "packages/fixture/src/index.ts"), "export const answer = 42;\n");
    writeBaseline(root, currentBaseline(root));

    expect(checkMaintainability(root, baselinePath(root))).toEqual([]);
  });

  it("rejects oversized code in every repository code location", () => {
    const root = temporaryRoot();
    write(join(root, "packages/fixture/src/large.ts"), "void 0;\n".repeat(601));
    write(join(root, "packages/fixture/tests/large.test.ts"), "void 0;\n".repeat(801));
    write(join(root, "apps/fixture/vite.config.ts"), "void 0;\n".repeat(601));
    write(join(root, ".github/scripts/large.sh"), "true\n".repeat(601));
    writeBaseline(root, {...currentBaseline(root), exceptions: {}});

    expect(checkMaintainability(root, baselinePath(root))).toEqual([
      expect.objectContaining({path: ".github/scripts/large.sh", rule: "source-too-large"}),
      expect.objectContaining({path: "apps/fixture/vite.config.ts", rule: "source-too-large"}),
      expect.objectContaining({path: "packages/fixture/src/large.ts", rule: "source-too-large"}),
      expect.objectContaining({path: "packages/fixture/tests/large.test.ts", rule: "source-too-large"}),
    ]);
  });

  it("requires reviewed file exceptions to match exactly and locks in improvements", () => {
    const root = temporaryRoot();
    const path = join(root, "packages/fixture/src/large.ts");
    write(path, "// reviewed line\n".repeat(601));
    const baseline = currentBaseline(root);
    writeBaseline(root, baseline);
    expect(checkMaintainability(root, baselinePath(root))).toEqual([]);

    write(path, "// grew line\n".repeat(602));
    expect(checkMaintainability(root, baselinePath(root))).toEqual([
      expect.objectContaining({actual: 602, allowed: 601, rule: "baseline-drift"}),
    ]);

    write(path, "// improved line\n".repeat(599));
    expect(checkMaintainability(root, baselinePath(root))).toEqual([
      expect.objectContaining({actual: 599, rule: "stale-baseline"}),
    ]);
  });

  it("binds reviewed debt to a specific function identity", () => {
    const root = temporaryRoot();
    const path = join(root, "packages/fixture/src/functions.ts");
    write(path, `${longFunction("reviewed", 207)}\nexport function small() { return 1; }\n`);
    writeBaseline(root, currentBaseline(root));
    expect(checkMaintainability(root, baselinePath(root))).toEqual([]);

    write(path, `export function reviewed() { return 1; }\n\n${longFunction("replacement", 207)}`);
    expect(checkMaintainability(root, baselinePath(root))).toEqual([
      expect.objectContaining({
        function: expect.stringContaining("replacement"),
        rule: "function-lines",
      }),
      expect.objectContaining({
        function: expect.stringContaining("reviewed"),
        rule: "stale-baseline",
      }),
    ]);
  });

  it("counts anonymous callback bodies in their containing function", () => {
    const root = temporaryRoot();
    const callbacks = Array.from({length: 70}, (_, index) =>
      `  values.map((value) => value + ${String(index)});`).join("\n");
    write(
      join(root, "packages/fixture/src/callbacks.ts"),
      `export function containing(values: number[]): void {\n${callbacks}\n${callbacks}\n${callbacks}\n}\n`,
    );
    writeBaseline(root, {...currentBaseline(root), exceptions: {}});

    expect(checkMaintainability(root, baselinePath(root))).toEqual([
      expect.objectContaining({
        function: expect.stringContaining("containing"),
        rule: "function-lines",
      }),
    ]);
  });

  it("counts logical assignments, defaults, and optional-chain branches", () => {
    const root = temporaryRoot();
    const branches = Array.from({length: 9}, (_, index) => [
      `  value &&= ${String(index)};`,
      `  value ||= ${String(index)};`,
      `  value ??= ${String(index)};`,
      "  object?.run?.();",
    ]).flat().join("\n");
    write(
      join(root, "packages/fixture/src/complex.ts"),
      `export function complex(value = 1, object?: {run?(): void}) {\n${branches}\n  return value;\n}\n`,
    );
    writeBaseline(root, {...currentBaseline(root), exceptions: {}});

    expect(checkMaintainability(root, baselinePath(root))).toEqual([
      expect.objectContaining({
        function: expect.stringContaining("complex"),
        rule: "function-complexity",
      }),
    ]);
  });

  it("uses collision-safe identities for object owners and method kinds", () => {
    const root = temporaryRoot();
    const branches = Array.from({length: 26}, (_, index) =>
      `    if (value === ${String(index)}) return ${String(index)};`).join("\n");
    write(
      join(root, "packages/fixture/src/owners.ts"),
      `export const first = {
  run(value: number): number {
${branches}
    return -1;
  },
  "run#2"(value: number): number {
${branches}
    return -1;
  },
};
export const second = {
  run(value: number): number {
${branches}
    return -1;
  },
};
export class Example {
  static get run(): number { return 1; }
  get run(): number { return 1; }
}
`,
    );
    const baseline = currentBaseline(root);
    const functions = baseline.exceptions["packages/fixture/src/owners.ts"]?.functions ?? {};
    const ids = Object.keys(functions);

    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(ids.some((id) => id.includes("object-binding:first"))).toBe(true);
    expect(ids.some((id) => id.includes("object-binding:second"))).toBe(true);
    expect(ids.some((id) => id.includes("run%232"))).toBe(true);

    const measured = measureMaintainability(root).metrics[0]?.functions ?? [];
    const classMethods = measured.filter((metric) => metric.id.includes("class-") && metric.id.includes("run"));
    expect(classMethods.map((metric) => metric.id)).toEqual([
      expect.stringContaining("class-instance-get:run"),
      expect.stringContaining("class-static-get:run"),
    ]);
  });

  it("binds class fields and anonymous classes to placement, privacy, and owner", () => {
    const root = temporaryRoot();
    const branches = Array.from({length: 26}, (_, index) =>
      `      if (value === ${String(index)}) return ${String(index)};`).join("\n");
    const arrow = `(value: number): number => {\n${branches}\n      return -1;\n    }`;
    write(
      join(root, "packages/fixture/src/class-owners.ts"),
      `export class Fields {
  field = ${arrow};
  static field = ${arrow};
  #privateField = ${arrow};
  static #staticPrivateField = ${arrow};
}
export const owners = {
  first: class { field = ${arrow}; },
  second: class { field = ${arrow}; },
};
let assigned: unknown;
assigned = class { static field = ${arrow}; };
void assigned;
`,
    );
    const baseline = currentBaseline(root);
    const functions = baseline.exceptions["packages/fixture/src/class-owners.ts"]?.functions ?? {};
    const ids = Object.keys(functions);

    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
    expect(ids).toEqual(expect.arrayContaining([
      expect.stringContaining("class-instance-public-field-function:field"),
      expect.stringContaining("class-static-public-field-function:field"),
      expect.stringContaining("class-instance-private-field-function:%23privateField"),
      expect.stringContaining("class-static-private-field-function:%23staticPrivateField"),
      expect.stringContaining("class-expression-object-property:first"),
      expect.stringContaining("class-expression-object-property:second"),
      expect.stringContaining("class-expression-assignment:assigned"),
    ]));
  });

  it("counts only optional-chain boundaries that branch", () => {
    const root = temporaryRoot();
    write(
      join(root, "packages/fixture/src/optional.ts"),
      "export function optional(value?: {nested: {run(): number}}): number | undefined { return value?.nested.run(); }\n",
    );

    const optional = measureMaintainability(root).metrics[0]?.functions[0];
    expect(optional).toMatchObject({complexity: 2});
  });

  it("parses extension-appropriate TypeScript, decorators, JSX, and CommonJS", () => {
    const root = temporaryRoot();
    write(join(root, "packages/fixture/src/assertion.ts"), "export const value = <number>1;\n");
    write(join(root, "packages/fixture/src/component.tsx"), "export const View = () => <main />;\n");
    write(join(root, "packages/fixture/src/decorator.ts"), "@sealed\nexport class Example {}\n");
    write(join(root, "packages/fixture/src/return.cjs"), "if (require.main !== module) return;\n");

    expect(measureMaintainability(root).findings).toEqual([]);
  });

  it("counts CR-only physical lines", () => {
    const root = temporaryRoot();
    write(join(root, "packages/fixture/src/cr.ts"), "void 0;\r".repeat(601));
    writeBaseline(root, {...currentBaseline(root), exceptions: {}});

    expect(checkMaintainability(root, baselinePath(root))).toEqual([
      expect.objectContaining({actual: 601, rule: "source-too-large"}),
    ]);
  });

  it("rejects symbolic links in every source path component", () => {
    const root = temporaryRoot();
    const external = join(root, "external");
    write(join(external, "tracked.ts"), "export const outside = true;\n");
    write(join(root, "packages/fixture/src/tracked.ts"), "export const original = true;\n");
    const added = spawnSync("git", ["add", "packages/fixture/src/tracked.ts"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(added.status).toBe(0);
    rmSync(join(root, "packages/fixture/src"), {force: true, recursive: true});
    symlinkSync(external, join(root, "packages/fixture/src"));

    expect(measureMaintainability(root).findings).toEqual([
      expect.objectContaining({path: "packages/fixture/src/tracked.ts", rule: "source-not-regular"}),
    ]);
  });

  it("returns a structured finding for a cached but deleted source", () => {
    const root = temporaryRoot();
    const path = join(root, "packages/fixture/src/deleted.ts");
    write(path, "export const deleted = true;\n");
    expect(spawnSync("git", ["add", "packages/fixture/src/deleted.ts"], {cwd: root}).status).toBe(0);
    rmSync(path);

    expect(measureMaintainability(root).findings).toEqual([
      expect.objectContaining({path: "packages/fixture/src/deleted.ts", rule: "source-not-regular"}),
    ]);
  });

  it("rejects stale exceptions for missing files", () => {
    const root = temporaryRoot();
    const baseline = currentBaseline(root);
    baseline.exceptions["packages/fixture/src/missing.ts"] = {lines: 700};
    writeBaseline(root, baseline);

    expect(checkMaintainability(root, baselinePath(root))).toEqual([
      {
        detail: "baseline references a missing or unmeasured file",
        path: "packages/fixture/src/missing.ts",
        rule: "stale-baseline",
      },
    ]);
  });
});
