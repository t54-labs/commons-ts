import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {checkArchitecture} from "../src/check-architecture.ts";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const container = mkdtempSync(join(tmpdir(), "commons-architecture-test-"));
  temporaryDirectories.push(container);
  const root = join(container, "repository");
  mkdirSync(root);
  const initialized = spawnSync("git", ["init", "--quiet"], {cwd: root, encoding: "utf8"});
  if (initialized.status !== 0) throw new Error(initialized.stderr);
  return root;
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, content, "utf8");
}

function workspace(root: string, directory: string, name: string): void {
  write(join(root, directory, "package.json"), `${JSON.stringify({name}, null, 2)}\n`);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("repository architecture dependency checks", () => {
  it("excludes type-only imports and exports from the runtime graph", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(
      join(root, "packages/fixture/src/a.ts"),
      'import type {B} from "./b.js";\nexport interface A {b: B}\n',
    );
    write(
      join(root, "packages/fixture/src/b.ts"),
      'export type {A} from "./a.js";\nexport interface B {value: string}\n',
    );

    expect(checkArchitecture(root)).toEqual([]);
  });

  it("reports a deterministic runtime import chain with source lines", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(
      join(root, "packages/fixture/src/a.ts"),
      'export {valueB} from "./b.js";\nexport const valueA = "a";\n',
    );
    write(
      join(root, "packages/fixture/src/b.ts"),
      'export const valueB = import("./c.js", {with: {type: "json"}});\n',
    );
    write(
      join(root, "packages/fixture/src/c.ts"),
      'const value = require("./a.js");\nexport default value;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail:
          "packages/fixture/src/a.ts:1 -> packages/fixture/src/b.ts:1 -> packages/fixture/src/c.ts:1 -> packages/fixture/src/a.ts",
        line: 1,
        path: "packages/fixture/src/a.ts",
        rule: "runtime-cycle",
      },
    ]);
  });

  it("treats mixed type and value imports as runtime dependencies", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(
      join(root, "packages/fixture/src/a.ts"),
      'import {type B, valueB} from "./b.js";\nexport const valueA: B = valueB;\n',
    );
    write(
      join(root, "packages/fixture/src/b.ts"),
      'import {valueA} from "./a.js";\nexport type B = string;\nexport const valueB = valueA;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail:
          "packages/fixture/src/a.ts:1 -> packages/fixture/src/b.ts:1 -> packages/fixture/src/a.ts",
        line: 1,
        path: "packages/fixture/src/a.ts",
        rule: "runtime-cycle",
      },
    ]);
  });

  it("reports direct self-import cycles", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(
      join(root, "packages/fixture/src/index.ts"),
      'export {value} from "./index.js";\nexport const value = true;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail: "packages/fixture/src/index.ts:1 -> packages/fixture/src/index.ts",
        line: 1,
        path: "packages/fixture/src/index.ts",
        rule: "runtime-cycle",
      },
    ]);
  });

  it("rejects package-to-app and app-to-repository runtime dependencies", () => {
    const root = temporaryRoot();
    workspace(root, "packages/runtime", "runtime");
    workspace(root, "apps/console", "console");
    workspace(root, "tools/repository", "repository-tools");
    write(join(root, "apps/console/src/view.ts"), "export const view = true;\n");
    write(join(root, "tools/repository/src/check.ts"), "export const check = true;\n");
    write(
      join(root, "packages/runtime/src/index.ts"),
      'import {view} from "../../../apps/console/src/view.js";\nexport {view};\n',
    );
    write(
      join(root, "apps/console/src/main.ts"),
      'import {check} from "../../../tools/repository/src/check.js";\nvoid check;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail:
          "application and example source must not depend on repository or deployment internals: apps/console/src/main.ts -> tools/repository/src/check.ts",
        line: 1,
        path: "apps/console/src/main.ts",
        rule: "forbidden-runtime-import",
      },
      {
        detail:
          "package production source must not depend on application or example source: packages/runtime/src/index.ts -> apps/console/src/view.ts",
        line: 1,
        path: "packages/runtime/src/index.ts",
        rule: "forbidden-runtime-import",
      },
    ]);
  });

  it("protects package testing infrastructure from production imports", () => {
    const root = temporaryRoot();
    workspace(root, "packages/runtime", "runtime");
    write(
      join(root, "packages/runtime/src/domain.ts"),
      'import {helper} from "./testing/helper.js";\nexport const domain = helper;\n',
    );
    write(
      join(root, "packages/runtime/src/testing/helper.ts"),
      "export const helper = true;\n",
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail:
          "package production source must not depend on package testing infrastructure: packages/runtime/src/domain.ts -> packages/runtime/src/testing/helper.ts",
        line: 1,
        path: "packages/runtime/src/domain.ts",
        rule: "forbidden-runtime-import",
      },
    ]);
  });

  it("allows testing infrastructure to depend on testing and production source", () => {
    const root = temporaryRoot();
    workspace(root, "packages/runtime", "runtime");
    write(join(root, "packages/runtime/src/domain.ts"), "export const domain = true;\n");
    write(
      join(root, "packages/runtime/src/testing/helper.ts"),
      'import {other} from "./other.js";\nimport {domain} from "../domain.js";\nexport const helper = other || domain;\n',
    );
    write(join(root, "packages/runtime/src/testing/other.ts"), "export const other = true;\n");

    expect(checkArchitecture(root)).toEqual([]);
  });

  it("resolves indexes, emitted extensions, workspace subpaths, queries, and fragments", () => {
    const root = temporaryRoot();
    workspace(root, "packages/runtime", "runtime");
    workspace(root, "apps/console", "console");
    write(
      join(root, "packages/runtime/src/index.ts"),
      'export {feature} from "./feature";\nexport {moduleValue} from "./module.mjs#worker";\n',
    );
    write(
      join(root, "packages/runtime/src/feature/index.ts"),
      'import {component} from "./component.js?raw";\nexport const feature = component;\n',
    );
    write(join(root, "packages/runtime/src/feature/component.tsx"), "export const component = true;\n");
    write(join(root, "packages/runtime/src/module.mts"), "export const moduleValue = true;\n");
    write(
      join(root, "apps/console/src/main.ts"),
      [
        'import {moduleValue} from "runtime?browser#main";',
        'import {feature} from "runtime/feature?browser#main";',
        'require("./missing.js", {});',
        "void feature; void moduleValue;",
      ].join("\n"),
    );

    expect(checkArchitecture(root)).toEqual([]);
  });

  it("rejects app imports of deployment internals", () => {
    const root = temporaryRoot();
    workspace(root, "apps/console", "console");
    write(join(root, "deploy/helper.mjs"), "export const helper = true;\n");
    write(
      join(root, "apps/console/src/main.ts"),
      'import {helper} from "../../../deploy/helper.mjs";\nvoid helper;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail:
          "application and example source must not depend on repository or deployment internals: apps/console/src/main.ts -> deploy/helper.mjs",
        line: 1,
        path: "apps/console/src/main.ts",
        rule: "forbidden-runtime-import",
      },
    ]);
  });

  it("rejects relative imports that resolve outside the repository", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(join(dirname(root), "outside.ts"), "export const outside = true;\n");
    write(
      join(root, "packages/fixture/src/index.ts"),
      'import {outside} from "../../../../outside.js";\nvoid outside;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail: "relative runtime import resolves outside repository: ../../../../outside.js",
        line: 1,
        path: "packages/fixture/src/index.ts",
        rule: "outside-repository-import",
      },
    ]);
  });

  it("rejects runtime imports through an external symbolic-link directory", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    const externalDirectory = join(dirname(root), "external-runtime-target");
    write(join(externalDirectory, "value.ts"), "export const value = true;\n");
    mkdirSync(join(root, "packages/fixture/src"), {recursive: true});
    symlinkSync(
      externalDirectory,
      join(root, "packages/fixture/src/linked"),
    );
    write(
      join(root, "packages/fixture/src/index.ts"),
      'import {value} from "./linked/value.js";\nvoid value;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail: "relative runtime import resolves outside repository: ./linked/value.js",
        line: 1,
        path: "packages/fixture/src/index.ts",
        rule: "outside-repository-import",
      },
    ]);
  });

  it("does not resolve runtime imports through an internal symbolic-link directory", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    const sourceDirectory = join(root, "packages/fixture/src");
    write(join(sourceDirectory, "real/value.ts"), "export const value = true;\n");
    symlinkSync(join(sourceDirectory, "real"), join(sourceDirectory, "linked"));
    write(
      join(sourceDirectory, "index.ts"),
      'import {value} from "./linked/value.js";\nvoid value;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail: "runtime module cannot be resolved: ./linked/value.js",
        line: 1,
        path: "packages/fixture/src/index.ts",
        rule: "unresolved-runtime-import",
      },
    ]);
  });

  it("fails closed when a scanned source file cannot be parsed", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(join(root, "packages/fixture/src/index.ts"), "export const broken = ;\n");

    expect(checkArchitecture(root)).toEqual([
      expect.objectContaining({
        line: 1,
        path: "packages/fixture/src/index.ts",
        rule: "source-parse-error",
      }),
    ]);
  });

  it("distinguishes TypeScript assertions from TSX elements", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(
      join(root, "packages/fixture/src/index.ts"),
      "const value = <number>1;\nexport {value};\n",
    );
    write(
      join(root, "packages/fixture/src/view.tsx"),
      "export const view = <main />;\n",
    );

    expect(checkArchitecture(root)).toEqual([]);
  });

  it("rejects TypeScript-only syntax in JavaScript files", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(
      join(root, "packages/fixture/src/index.js"),
      "export const value: number = 1;\n",
    );

    expect(checkArchitecture(root)).toEqual([
      expect.objectContaining({
        line: 1,
        path: "packages/fixture/src/index.js",
        rule: "source-parse-error",
      }),
    ]);
  });

  it("accepts legacy decorator syntax in TypeScript files", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(
      join(root, "packages/fixture/src/index.ts"),
      [
        "function registered(value: Function): void { void value; }",
        "@registered",
        "export class Decorated {}",
        "",
      ].join("\n"),
    );

    expect(checkArchitecture(root)).toEqual([]);
  });

  it("fails closed when workspace source is a symbolic link", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(join(root, "outside.ts"), "export const hiddenDependency = true;\n");
    mkdirSync(join(root, "packages/fixture/src"), {recursive: true});
    symlinkSync(
      join(root, "outside.ts"),
      join(root, "packages/fixture/src/index.ts"),
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail: "workspace source must be a regular file",
        line: 1,
        path: "packages/fixture/src/index.ts",
        rule: "source-not-regular",
      },
    ]);
  });

  it("fails closed when an indexed source has a symbolic-link parent", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    const sourceDirectory = join(root, "packages/fixture/src");
    const sourcePath = join(sourceDirectory, "index.ts");
    write(sourcePath, "export const original = true;\n");
    const staged = spawnSync("git", ["add", "packages/fixture/src/index.ts"], {
      cwd: root,
      encoding: "utf8",
    });
    if (staged.status !== 0) throw new Error(staged.stderr);

    rmSync(sourceDirectory, {recursive: true});
    const externalDirectory = join(dirname(root), "external-source");
    write(join(externalDirectory, "index.ts"), "export const escaped = true;\n");
    symlinkSync(externalDirectory, sourceDirectory);

    expect(checkArchitecture(root)).toEqual([
      {
        detail: "workspace source must be a regular file",
        line: 1,
        path: "packages/fixture/src/index.ts",
        rule: "source-not-regular",
      },
    ]);
  });

  it("fails closed when a runtime source import cannot be resolved", () => {
    const root = temporaryRoot();
    workspace(root, "packages/fixture", "fixture");
    write(
      join(root, "packages/fixture/src/index.ts"),
      'import {missing} from "./missing.js";\nvoid missing;\n',
    );

    expect(checkArchitecture(root)).toEqual([
      {
        detail: "runtime module cannot be resolved: ./missing.js",
        line: 1,
        path: "packages/fixture/src/index.ts",
        rule: "unresolved-runtime-import",
      },
    ]);
  });
});
