import {mkdtempSync, rmSync} from "node:fs";
import {mkdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, createScopeManager} from "../src/config/index.js";
import type {GitInspector} from "../src/config/index.js";
import {
  scopedProject,
  type RemoteCommandContext,
} from "../src/cli/remote-support.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-remote-support-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("remote command scope resolution", () => {
  it("uses the enrolled workspace Project for the matching remote", () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const git: GitInspector = {findRoot: () => null, remoteUrl: () => null};
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const scope = createScopeManager({paths, git});
    scope.enroll({
      workspace,
      mode: "remote",
      remote: "work",
      project: "workspace-project",
      scope: "work",
    });
    const context = {cwd: workspace, scope} as RemoteCommandContext;

    expect(scopedProject(context, "work")).toBe("workspace-project");
    expect(scopedProject(context, "other")).toBeUndefined();
  });
});
