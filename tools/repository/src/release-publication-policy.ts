import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";

export interface ReleasePublicationPolicy {
  action: "publish" | "verify";
  release_latest: boolean;
}

const stablePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const prereleasePattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function stableVersion(value: string): readonly [bigint, bigint, bigint] {
  if (!stablePattern.test(value)) {
    throw new Error(`invalid stable version: ${value}`);
  }
  const values = value.split(".").map((part) => BigInt(part));
  return [values[0] ?? 0n, values[1] ?? 0n, values[2] ?? 0n];
}

function compare(
  left: readonly [bigint, bigint, bigint],
  right: readonly [bigint, bigint, bigint],
): number {
  const pairs = [
    [left[0], right[0]],
    [left[1], right[1]],
    [left[2], right[2]],
  ] as const;
  for (const [leftPart, rightPart] of pairs) {
    if (leftPart > rightPart) return 1;
    if (leftPart < rightPart) return -1;
  }
  return 0;
}

export function releasePublicationPolicy(options: {
  exactVersionExists: boolean;
  latestVersion?: string;
  publishedVersions: readonly string[];
  targetVersion: string;
}): ReleasePublicationPolicy {
  const target = stableVersion(options.targetVersion);
  const publishedStable = options.publishedVersions
    .map((version) => {
      if (stablePattern.test(version)) return {parsed: stableVersion(version), version};
      if (prereleasePattern.test(version)) return null;
      throw new Error(`invalid published npm version: ${version}`);
    })
    .filter((value): value is {parsed: readonly [bigint, bigint, bigint]; version: string} =>
      value !== null,
    );
  const publishedNames = new Set(options.publishedVersions);
  if (publishedNames.size !== options.publishedVersions.length) {
    throw new Error("npm registry returned duplicate published versions");
  }
  if (publishedNames.has(options.targetVersion) !== options.exactVersionExists) {
    throw new Error("npm exact-version lookup disagrees with the versions index");
  }
  if (options.latestVersion && !publishedNames.has(options.latestVersion)) {
    throw new Error("npm latest tag points outside the published versions index");
  }
  const highestPublishedStable = publishedStable.reduce<
    {parsed: readonly [bigint, bigint, bigint]; version: string} | undefined
  >((highest, value) =>
    !highest || compare(value.parsed, highest.parsed) > 0 ? value : highest,
  undefined);
  const comparison = options.latestVersion
    ? compare(target, stableVersion(options.latestVersion))
    : 1;
  if (options.exactVersionExists && (!options.latestVersion || comparison > 0)) {
    throw new Error("existing version is newer than the npm latest tag");
  }
  if (!options.exactVersionExists && comparison <= 0) {
    throw new Error("refusing an out-of-order stable npm publication");
  }
  if (
    !options.exactVersionExists
    && highestPublishedStable
    && compare(target, highestPublishedStable.parsed) <= 0
  ) {
    throw new Error(
      `refusing a stable npm publication at or below ${highestPublishedStable.version}`,
    );
  }
  return options.exactVersionExists
    ? {action: "verify", release_latest: comparison === 0}
    : {action: "publish", release_latest: true};
}

function main(): void {
  const {values} = parseArgs({
    options: {
      existing: {type: "boolean", default: false},
      latest: {type: "string"},
      published: {type: "string", multiple: true, default: []},
      target: {type: "string"},
    },
    strict: true,
  });
  if (!values.target) throw new Error("--target is required");
  process.stdout.write(
    `${JSON.stringify(releasePublicationPolicy({
      exactVersionExists: values.existing,
      ...(values.latest ? {latestVersion: values.latest} : {}),
      publishedVersions: values.published,
      targetVersion: values.target,
    }))}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
