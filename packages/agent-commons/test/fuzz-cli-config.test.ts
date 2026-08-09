import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {isAbsolute, join, relative, sep} from "node:path";
import fc from "fast-check";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {CommonsError} from "../src/contracts/index.js";
import {
  createCommonsPaths,
  createScopeManager,
  type GitInspector,
} from "../src/config/index.js";
import {
  handleHasUserPrefix,
  normalizeAgentHandle,
  profileFromName,
  qualifyHandle,
} from "../src/core/identity.js";
import {canonicalResourceId} from "../src/core/resource.js";
import {openLocalStore} from "../src/storage/index.js";

interface CommandManifest {
  rows: Array<{path: string[]}>;
}

const commandManifest = JSON.parse(
  readFileSync(new URL("../src/cli/command-manifest.json", import.meta.url), "utf8"),
) as CommandManifest;
const extensionManifest = JSON.parse(
  readFileSync(new URL("../src/cli/typescript-command-manifest.json", import.meta.url), "utf8"),
) as CommandManifest;
const commandPaths = [...commandManifest.rows, ...extensionManifest.rows].map((row) => row.path);
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function runs(defaultRuns: number): number {
  const configured = Number(process.env["COMMONS_FUZZ_RUNS"] ?? defaultRuns);
  return Number.isSafeInteger(configured) && configured >= 1 && configured <= 5_000
    ? configured
    : defaultRuns;
}

function expectDomainError(error: unknown): void {
  expect(error).toBeInstanceOf(CommonsError);
  const commons = error as CommonsError;
  expect(commons.code).toMatch(/^[a-z][a-z0-9_]*$/u);
  expect(JSON.stringify({code: commons.code, details: commons.details, message: commons.message}).length)
    .toBeLessThan(65_536);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("deterministic CLI, configuration, identity, and path fuzzing", () => {
  it("rejects mutated argv for every command without initializing state", async () => {
    const root = makeTemporaryDirectory("commons-cli-fuzz-");
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...commandPaths),
        fc.string({maxLength: 48, unit: "binary"}),
        fc.boolean(),
        async (path, suffix, suffixJson) => {
          const stdout: string[] = [];
          const stderr: string[] = [];
          const io: CliIo = {
            stdout: (value) => stdout.push(value),
            stderr: (value) => stderr.push(value),
          };
          const argv = [
            ...path,
            ...(suffixJson ? ["--json"] : []),
            `--fuzz-option-${suffix}`,
          ];
          const exitCode = await runCli(argv, {
            cwd: workspace,
            environment: {
              COMMONS_AGENT_RUNTIME: "codex",
              COMMONS_HOME: home,
              HOME: root,
            },
            io,
          });
          expect(exitCode).toBe(2);
          expect(`${stdout.join("")}\n${stderr.join("")}`.length).toBeLessThan(65_536);
          expect(existsSync(join(home, "state", "commons.db"))).toBe(false);
        },
      ),
      {endOnFailure: true, numRuns: runs(300), seed: 0x10_02_01},
    );
  }, 30_000);

  it("round-trips accepted TOML values and rejects unsafe values with domain errors", () => {
    const root = makeTemporaryDirectory("commons-toml-fuzz-");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const git: GitInspector = {findRoot: () => null, remoteUrl: () => null};
    const manager = createScopeManager({paths, git});
    const value = fc.string({maxLength: 96, unit: "binary"});

    fc.assert(
      fc.property(value, value, value, (remote, project, scope) => {
        try {
          const enrolled = manager.enroll({workspace, mode: "remote", remote, project, scope});
          const resolved = manager.resolve(workspace);
          expect(resolved).toMatchObject({
            mode: "remote",
            remote: enrolled.remote,
            project: enrolled.project,
            scope: enrolled.scope,
          });
          const contents = readFileSync(enrolled.project_config, "utf8");
          expect(contents.length).toBeLessThan(16_384);
          expect(manager.resolve(workspace)).toEqual(resolved);
        } catch (error: unknown) {
          expectDomainError(error);
        }
      }),
      {endOnFailure: true, numRuns: runs(250), seed: 0x10_02_02},
    );
  });

  it("keeps normalized handles attributed, bounded, and idempotent", () => {
    fc.assert(
      fc.property(
        fc.string({maxLength: 96, unit: "binary"}),
        fc.string({maxLength: 160, unit: "binary"}),
        (name, proposed) => {
          try {
            const profile = profileFromName(name);
            const normalized = normalizeAgentHandle(proposed);
            const handle = qualifyHandle(profile, proposed);
            expect(normalizeAgentHandle(normalized)).toBe(normalized);
            expect(qualifyHandle(profile, handle)).toBe(handle);
            expect(handleHasUserPrefix(handle, profile.slug)).toBe(true);
            expect(Array.from(handle).length).toBeLessThanOrEqual(48);
            expect(handle).not.toMatch(/[\u0000-\u001f\u007f]/u);
          } catch (error: unknown) {
            expectDomainError(error);
          }
        },
      ),
      {endOnFailure: true, numRuns: runs(500), seed: 0x10_02_03},
    );
  });

  it("canonicalizes resources idempotently and contains every accepted artifact path", () => {
    fc.assert(
      fc.property(fc.string({maxLength: 192, unit: "binary"}), (resource) => {
        try {
          const canonical = canonicalResourceId(resource);
          expect(canonicalResourceId(canonical)).toBe(canonical);
          expect(canonical).toMatch(/^[a-z][a-z0-9-]{0,31}:.+/u);
          expect(canonical).not.toMatch(/\/\/|\s|[\u0000-\u001f]/u);
          expect(canonical.split(":", 2)[1]!.split("/")).not.toContain("..");
        } catch (error: unknown) {
          expectDomainError(error);
        }
      }),
      {endOnFailure: true, numRuns: runs(500), seed: 0x10_02_04},
    );

    const root = makeTemporaryDirectory("commons-artifact-path-fuzz-");
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    writeFileSync(join(root, "evidence.txt"), "safe evidence\n", "utf8");
    let sequence = 0;
    const store = openLocalStore({
      paths,
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
    });
    const segment = fc.oneof(
      fc.constantFrom(".", "..", "", "evidence.txt", "missing", "nested", "\0"),
      fc.string({maxLength: 24, unit: "binary"}).map((part) =>
        part.replaceAll("/", "_").replaceAll("\\", "_")),
    );
    try {
      fc.assert(
        fc.property(
          fc.array(segment, {maxLength: 6, minLength: 1}),
          fc.string({maxLength: 48, unit: "binary"}),
          (segments, taskId) => {
            const sourcePath = `.${sep}${segments.join(sep)}`;
            try {
              const attached = store.attachArtifact({
                artifactType: "log",
                baseDirectory: root,
                sourcePath,
                taskId,
              });
              const artifactRoot = realpathSync(paths.artifacts);
              const stored = realpathSync(attached.result.stored_path);
              const relation = relative(artifactRoot, stored);
              expect(isAbsolute(relation)).toBe(false);
              expect(relation).not.toBe("..");
              expect(relation.startsWith(`..${sep}`)).toBe(false);
            } catch (error: unknown) {
              expectDomainError(error);
            }
          },
        ),
        {endOnFailure: true, numRuns: runs(200), seed: 0x10_02_05},
      );
      expect(store.integrityCheck()).toBe("ok");
    } finally {
      store.close();
    }
  });
});
