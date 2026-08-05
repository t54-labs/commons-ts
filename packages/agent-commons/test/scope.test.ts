import {mkdtempSync, readFileSync, realpathSync, statSync} from "node:fs";
import {mkdir, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {CommonsError} from "../src/contracts/index.js";
import {createCommonsPaths, createScopeManager} from "../src/config/index.js";
import type {GitInspector} from "../src/config/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-scope-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function fakeGit(root: string | null, remoteUrl: string | null = null): GitInspector {
  return {
    findRoot: () => root,
    remoteUrl: () => remoteUrl,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, {force: true, recursive: true})),
  );
});

describe("scope-first workspace enrollment", () => {
  it("returns unknown without creating or enrolling state", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const canonicalWorkspace = realpathSync.native(workspace);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const manager = createScopeManager({paths, git: fakeGit(null)});

    expect(manager.resolve(workspace)).toEqual({
      mode: "unknown",
      source: "default",
      workspace: canonicalWorkspace,
      project_config: join(canonicalWorkspace, ".commons", "project.toml"),
      remote: null,
      project: null,
      scope: null,
      needs_user_decision: true,
      prompt:
        "This workspace has no Commons scope. Ask the user whether it should be remote work, local-only, or disabled before registering with Commons.",
    });
  });

  it("enrolls a Git workspace remotely and round-trips untrusted TOML strings", async () => {
    const root = makeTemporaryDirectory();
    const repository = join(root, "repo");
    const nested = join(repository, "packages", "api");
    await mkdir(nested, {recursive: true});
    const canonicalRepository = realpathSync.native(repository);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const manager = createScopeManager({paths, git: fakeGit(repository)});
    const project = "fixture-\"project\nnext";

    expect(
      manager.enroll({
        workspace: nested,
        mode: "remote",
        remote: "default",
        project,
        scope: "work",
      }),
    ).toMatchObject({
      mode: "remote",
      source: "project",
      workspace: canonicalRepository,
      remote: "default",
      project,
      scope: "work",
      needs_user_decision: false,
    });

    const projectConfig = join(canonicalRepository, ".commons", "project.toml");
    expect(readFileSync(projectConfig, "utf8")).toBe(
      '[commons]\nmode = "remote"\nremote = "default"\nproject = "fixture-\\"project\\nnext"\nscope = "work"\n',
    );
    expect(manager.resolve(nested).project_config).toBe(projectConfig);
  });

  it.each([
    {mode: "local" as const, expectedScope: "local"},
    {mode: "disabled" as const, expectedScope: "disabled"},
  ])("supplies the default scope for $mode enrollment", async ({mode, expectedScope}) => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const manager = createScopeManager({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      git: fakeGit(null),
    });

    expect(manager.enroll({workspace, mode})).toMatchObject({
      mode,
      scope: expectedScope,
      remote: null,
      project: null,
    });
  });

  it("resolves the first matching global path or Git remote rule", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "work", "api");
    await mkdir(workspace, {recursive: true});
    const canonicalWorkspace = realpathSync.native(workspace);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const manager = createScopeManager({
      paths,
      git: fakeGit(workspace, "git@github.com:t54-labs/fixture.git"),
    });

    manager.addRule({
      matchPath: join(root, "personal", "*"),
      mode: "disabled",
    });
    manager.addRule({
      matchGitRemote: "git@github.com:t54-labs/*.git",
      mode: "remote",
      remote: "default",
      project: "fixture-team",
      scope: "work",
    });

    expect(manager.resolve(workspace)).toMatchObject({
      mode: "remote",
      source: "global-rule",
      workspace: canonicalWorkspace,
      project_config: paths.config,
      remote: "default",
      project: "fixture-team",
      scope: "work",
    });
    expect(statSync(paths.config).mode & 0o777).toBe(0o600);
  });

  it("rejects invalid and incomplete scope entries", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const manager = createScopeManager({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      git: fakeGit(null),
    });

    expect(() => manager.enroll({workspace, mode: "remote"})).toThrowError(
      expect.objectContaining({message: "remote Commons scope requires --remote and --project"}),
    );
    expect(() =>
      manager.addRule({mode: "local"}),
    ).toThrowError("workspace rule requires --match-path or --match-git-remote");
    expect(() => manager.resolve(workspace)).not.toThrow(CommonsError);
  });
});
