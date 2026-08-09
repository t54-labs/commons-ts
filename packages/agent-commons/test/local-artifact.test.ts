import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-artifact-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local artifact storage", () => {
  it("never overwrites a collision and removes a file after metadata persistence fails", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const firstSource = join(root, "first.txt");
    const secondSource = join(root, "second.txt");
    writeFileSync(firstSource, "first evidence", "utf8");
    writeFileSync(secondSource, "second evidence", "utf8");
    const store = openLocalStore({
      paths,
      now: () => new Date("2026-08-06T07:10:00Z"),
      makeId: () => "artifact_0000000000000001",
    });

    const first = store.attachArtifact({artifactType: "log", sourcePath: firstSource});
    expect(readFileSync(first.result.stored_path, "utf8")).toBe("first evidence");
    expect(() =>
      store.attachArtifact({artifactType: "log", sourcePath: firstSource}),
    ).toThrowError(expect.objectContaining({code: "artifact_destination_exists"}));
    expect(readFileSync(first.result.stored_path, "utf8")).toBe("first evidence");

    const failedDestination = join(
      paths.artifacts,
      "unscoped",
      "artifact_0000000000000001-second.txt",
    );
    expect(() =>
      store.attachArtifact({artifactType: "log", sourcePath: secondSource}),
    ).toThrowError(expect.objectContaining({code: "artifact_persistence_failed"}));
    expect(() => readFileSync(failedDestination)).toThrow();
    expect(store.listArtifacts()).toHaveLength(1);
    store.close();
  });

  it("wraps destination filesystem failures as stable Commons errors", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const source = join(root, "evidence.txt");
    writeFileSync(source, "safe evidence", "utf8");
    const store = openLocalStore({paths});
    rmSync(paths.artifacts, {force: true, recursive: true});

    expect(() => store.attachArtifact({artifactType: "log", sourcePath: source})).toThrowError(
      expect.objectContaining({code: "artifact_destination_unavailable"}),
    );
    store.close();
  });
});
