import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join, resolve} from "node:path";

import {
  assertCandidateUnchanged,
  validateReleaseCandidate,
} from "../../../scripts/m7-evidence.mjs";

export function resolveRetainedSkillTarball(
  packageRoot,
  requestedTarball = process.env.COMMONS_RELEASE_CANDIDATE_TARBALL,
) {
  if (requestedTarball === undefined) return null;

  const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const candidate = validateReleaseCandidate({
    expectedPackage: `${packageJson.name}@${packageJson.version}`,
    repositoryRoot: resolve(packageRoot, "../.."),
    tarballPath: requestedTarball,
  });
  return {
    candidate,
    digest: candidate.digest,
    manifest: {
      filename: candidate.manifest.tarball.name,
      name: packageJson.name,
      version: packageJson.version,
    },
    tarball: candidate.path,
  };
}

export function selectSkillTarball({pack, packDirectory, retainedTarball}) {
  if (retainedTarball !== null) return retainedTarball;

  const packResult = JSON.parse(pack());
  assert.equal(packResult.length, 1);
  const manifest = packResult[0];
  assert.equal(manifest.name, "agent-commons");
  assert.ok(manifest.files.some((file) => file.path === "skill/SKILL.md"));
  assert.ok(manifest.files.some((file) => file.path === "skill/cline-rule.md"));
  assert.ok(manifest.files.some((file) => file.path === "dist/cli/command-manifest.json"));
  assert.ok(
    manifest.files.some((file) => file.path === "dist/cli/typescript-command-manifest.json"),
  );
  return {
    candidate: null,
    digest: null,
    manifest,
    tarball: join(packDirectory, manifest.filename),
  };
}

export function assertSkillTarballUnchanged(selectedTarball) {
  if (selectedTarball.candidate !== null) {
    assertCandidateUnchanged(selectedTarball.candidate);
  }
}
