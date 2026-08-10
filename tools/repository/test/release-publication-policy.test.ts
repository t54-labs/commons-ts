import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";
import {releasePublicationPolicy} from "../src/release-publication-policy.ts";

const policyPath = resolve(
  fileURLToPath(new URL("../src/release-publication-policy.ts", import.meta.url)),
);

describe("stable release publication policy", () => {
  it("publishes the first stable version as latest", () => {
    expect(
      releasePublicationPolicy({
        exactVersionExists: false,
        publishedVersions: [],
        targetVersion: "0.5.0",
      }),
    ).toEqual({action: "publish", release_latest: true});
  });

  it("publishes a later stable version as latest", () => {
    expect(
      releasePublicationPolicy({
        exactVersionExists: false,
        latestVersion: "0.5.0",
        publishedVersions: ["0.5.0"],
        targetVersion: "0.6.0",
      }),
    ).toEqual({action: "publish", release_latest: true});
  });

  it("rejects an out-of-order or duplicate publication", () => {
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: false,
        latestVersion: "0.5.0",
        publishedVersions: ["0.5.0"],
        targetVersion: "0.4.0",
      }),
    ).toThrow("out-of-order");
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: false,
        latestVersion: "0.5.0",
        publishedVersions: ["0.5.0"],
        targetVersion: "0.5.0",
      }),
    ).toThrow("exact-version lookup disagrees");
  });

  it("verifies an existing current latest version", () => {
    expect(
      releasePublicationPolicy({
        exactVersionExists: true,
        latestVersion: "0.5.0",
        publishedVersions: ["0.5.0"],
        targetVersion: "0.5.0",
      }),
    ).toEqual({action: "verify", release_latest: true});
  });

  it("verifies an existing historical version without moving latest", () => {
    expect(
      releasePublicationPolicy({
        exactVersionExists: true,
        latestVersion: "0.6.0",
        publishedVersions: ["0.5.0", "0.6.0"],
        targetVersion: "0.5.0",
      }),
    ).toEqual({action: "verify", release_latest: false});
  });

  it("rejects inconsistent registry state for an existing version", () => {
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: true,
        publishedVersions: ["0.5.0"],
        targetVersion: "0.5.0",
      }),
    ).toThrow("newer than the npm latest tag");
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: true,
        latestVersion: "0.4.0",
        publishedVersions: ["0.4.0", "0.5.0"],
        targetVersion: "0.5.0",
      }),
    ).toThrow("newer than the npm latest tag");
  });

  it("rejects non-stable versions", () => {
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: false,
        publishedVersions: [],
        targetVersion: "0.5.0-alpha.1",
      }),
    ).toThrow("invalid stable version");
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: false,
        publishedVersions: [],
        targetVersion: "01.5.0",
      }),
    ).toThrow("invalid stable version");
  });

  it("rejects a new stable version below an untagged published stable version", () => {
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: false,
        latestVersion: "0.5.0",
        publishedVersions: ["0.5.0", "0.7.0"],
        targetVersion: "0.6.0",
      }),
    ).toThrow("at or below 0.7.0");
  });

  it("rejects inconsistent npm registry indexes", () => {
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: false,
        latestVersion: "0.5.0",
        publishedVersions: ["0.5.0", "0.6.0"],
        targetVersion: "0.6.0",
      }),
    ).toThrow("exact-version lookup disagrees");
    expect(() =>
      releasePublicationPolicy({
        exactVersionExists: true,
        latestVersion: "0.6.0",
        publishedVersions: ["0.5.0"],
        targetVersion: "0.5.0",
      }),
    ).toThrow("latest tag points outside");
  });

  it("accepts repeated published versions through the workflow CLI", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        policyPath,
        "--target",
        "0.6.0",
        "--latest",
        "0.5.0",
        "--published",
        "0.4.0",
        "--published",
        "0.5.0",
      ],
      {encoding: "utf8"},
    );

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      action: "publish",
      release_latest: true,
    });
  });
});
