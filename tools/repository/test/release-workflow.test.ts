import {spawnSync} from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const workflowPath = resolve(repositoryRoot, ".github/workflows/release.yml");
const tagVerifierPath = resolve(
  repositoryRoot,
  ".github/scripts/verify-release-tag.sh",
);
const guidePath = resolve(repositoryRoot, "docs/releasing/supply-chain.md");

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function workflowJobs(workflow: string): Map<string, string> {
  const jobsStart = workflow.indexOf("\njobs:\n");
  if (jobsStart < 0) throw new Error("workflow jobs are missing");
  const body = workflow.slice(jobsStart + "\njobs:\n".length);
  const matches = [...body.matchAll(/^  ([a-z][a-z0-9-]*):\n/gmu)];
  return new Map(
    matches.map((match, index) => {
      const start = match.index;
      const end = matches[index + 1]?.index ?? body.length;
      return [String(match[1]), body.slice(start, end)];
    }),
  );
}

describe("stable release workflow contract", () => {
  it("is tag-only, serialized, and approval-gated", () => {
    const workflow = read(workflowPath);
    const jobs = workflowJobs(workflow);

    expect(workflow).toContain('      - "v*.*.*"');
    expect(workflow).not.toContain("workflow_dispatch:");
    expect(workflow).not.toContain("pull_request:");
    expect(workflow).not.toContain("branches:");
    expect(workflow).toContain("group: stable-agent-commons-release");
    expect(workflow).toContain("cancel-in-progress: false");
    expect(workflow).toContain("queue: max");
    expect([...jobs.keys()]).toEqual([
      "verify",
      "publish",
      "registry-verify",
      "release",
    ]);
    expect(jobs.get("publish")).toContain("environment: npm-release");
    expect(jobs.get("verify")).not.toContain("environment: npm-release");
  });

  it("separates OIDC, verification, and GitHub Release permissions", () => {
    const workflow = read(workflowPath);
    const jobs = workflowJobs(workflow);
    const publish = jobs.get("publish") ?? "";
    const registryVerify = jobs.get("registry-verify") ?? "";
    const release = jobs.get("release") ?? "";

    expect(publish).toContain("id-token: write");
    expect(publish).toContain("attestations: write");
    expect(publish).toContain("contents: read");
    expect(publish).not.toContain("contents: write");
    expect(registryVerify).toContain("contents: read");
    expect(registryVerify).not.toContain("id-token: write");
    expect(registryVerify).not.toContain("contents: write");
    expect(release).toContain("contents: write");
    expect(release).not.toContain("id-token: write");
    expect(workflow.match(/persist-credentials: false/gu)).toHaveLength(4);
    expect(workflow).toContain("Token-based npm publishing is forbidden");
    expect(workflow).toContain("NPM_PUBLISHING_BOUNDARY");
    expect(workflow).toContain("trusted-publisher-only");
    expect(workflow).not.toMatch(/^\s+(?:NPM_TOKEN|NODE_AUTH_TOKEN):/gmu);
    expect(workflow).not.toMatch(/npm_[A-Za-z0-9]{12,}/u);
    expect(workflow).not.toContain("secrets.");
  });

  it("pins every external action to a full commit", () => {
    const workflow = read(workflowPath);
    const uses = [...workflow.matchAll(/^\s+uses:\s+(\S+)(?:\s+#.*)?$/gmu)].map(
      (match) => String(match[1]),
    );

    expect(uses.length).toBeGreaterThanOrEqual(10);
    for (const action of uses) {
      expect(action).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[a-f0-9]{40}$/u);
    }
    expect(workflow).toContain(
      "actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6",
    );
  });

  it("builds once and binds SBOM and downstream jobs to the exact candidate", () => {
    const workflow = read(workflowPath);
    const artifactName = "release-candidate-${{ github.sha }}";

    expect(
      workflow.match(new RegExp(artifactName.replace(/[{}$]/gu, "\\$&"), "gu")),
    ).toHaveLength(4);
    expect(workflow.match(/check:release:candidate/gu)).toHaveLength(1);
    expect(workflow).toContain("create:release:sbom");
    expect(workflow).toContain('--tarball "${tarballs[0]}"');
    expect(workflow).toContain("RELEASE-CANDIDATE.json");
    expect(workflow).toContain("ARTIFACTS.sha256");
    expect(workflow).toContain("sbom-path: ${{ steps.candidate.outputs.sbom }}");
    expect(workflow).toContain('manifest.source?.commit !== process.env.GITHUB_SHA');
    expect(workflow).toContain('manifest.source?.tree !== git("rev-parse", "HEAD^{tree}")');
    expect(workflow).toContain("manifest.source?.lockfile_sha256");
    expect(workflow).toContain('--lockfile "${GITHUB_WORKSPACE}/package-lock.json"');
  });

  it("runs portable product gates before the release candidate is built", () => {
    const verify = workflowJobs(read(workflowPath)).get("verify") ?? "";
    const gate = verify.indexOf("Run the portable product release gate");
    const build = verify.indexOf("Build exact candidate and package-scoped SBOM");

    expect(gate).toBeGreaterThan(0);
    expect(build).toBeGreaterThan(gate);
    for (const command of [
      "npm run check",
      "npm run check:docs",
      "npm run check:entrypoints",
      "npm run check:public",
      "npm run check:parity",
    ]) {
      expect(verify).toContain(command);
    }
  });

  it("rechecks signed tag identity before every irreversible surface", () => {
    const workflow = read(workflowPath);
    const verifier = read(tagVerifierPath);

    expect(workflow.match(/verify-release-tag\.sh/gu)?.length).toBeGreaterThanOrEqual(5);
    expect(verifier).toContain("release?.tag_object_sha");
    expect(verifier).toContain("git/ref/tags/${expected_tag}");
    expect(verifier).toContain("git/tags/${expected_tag_object_sha}");
    expect(verifier).toContain(".verification.verified");
    expect(verifier).toContain('tag_target_sha" != "$GITHUB_SHA');
  });

  it("rejects a remote tag object that drifts after candidate creation", () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "commons-release-tag-test-"));
    try {
      const runGit = (...args: string[]): string => {
        const result = spawnSync("git", args, {cwd: root, encoding: "utf8"});
        if (result.status !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
      };
      runGit("init", "--quiet");
      runGit("config", "user.email", "fixture@example.invalid");
      runGit("config", "user.name", "Fixture User");
      writeFileSync(join(root, "source.txt"), "source\n");
      runGit("add", ".");
      runGit("commit", "--quiet", "-m", "release source");
      runGit("tag", "--annotate", "v0.5.0", "--message", "Release v0.5.0");
      const commit = runGit("rev-parse", "HEAD");
      const tagObject = runGit("rev-parse", "refs/tags/v0.5.0");
      const candidate = join(root, "RELEASE-CANDIDATE.json");
      writeFileSync(
        candidate,
        `${JSON.stringify({
          release: {tag: "v0.5.0", tag_object_sha: tagObject},
          source: {commit},
        })}\n`,
      );
      const bin = join(root, "bin");
      mkdirSync(bin);
      const gh = join(bin, "gh");
      writeFileSync(
        gh,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
const endpoint = args[1] ?? "";
const query = args[args.indexOf("--jq") + 1];
if (endpoint.includes("/git/ref/tags/")) process.stdout.write(process.env.GH_FAKE_REMOTE_TAG);
else if (query === ".object.type") process.stdout.write("commit");
else if (query === ".object.sha") process.stdout.write(process.env.GH_FAKE_COMMIT);
else if (query === ".verification.verified") process.stdout.write("true");
else process.exit(2);
`,
      );
      chmodSync(gh, 0o755);
      const environment = {
        ...process.env,
        GH_FAKE_COMMIT: commit,
        GH_FAKE_REMOTE_TAG: tagObject,
        GH_TOKEN: "fixture-token",
        GITHUB_REF_NAME: "v0.5.0",
        GITHUB_REPOSITORY: "example/commons-ts",
        GITHUB_SHA: commit,
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        RELEASE_CANDIDATE_MANIFEST: candidate,
      };
      const accepted = spawnSync(tagVerifierPath, [], {
        cwd: root,
        encoding: "utf8",
        env: environment,
      });
      expect(accepted.status, accepted.stderr).toBe(0);
      const drifted = spawnSync(tagVerifierPath, [], {
        cwd: root,
        encoding: "utf8",
        env: {...environment, GH_FAKE_REMOTE_TAG: "f".repeat(40)},
      });
      expect(drifted.status).toBe(1);
      expect(drifted.stderr).toContain("moved after candidate verification");
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  });

  it("verifies npm OIDC provenance and both GitHub attestation predicates", () => {
    const workflow = read(workflowPath);

    expect(workflow).toContain("verify:npm-provenance");
    expect(workflow).toContain('cmp --silent "$tarball" "$registry_tarball"');
    expect(workflow).toContain('--predicate-type "https://slsa.dev/provenance/v1"');
    expect(workflow).toContain('--predicate-type "https://cyclonedx.org/bom"');
    expect(workflow.match(/--signer-workflow/gu)).toHaveLength(2);
    expect(workflow.match(/--source-digest/gu)).toHaveLength(2);
    expect(workflow.match(/--deny-self-hosted-runners/gu)).toHaveLength(2);
  });

  it("prevents out-of-order latest tags and validates the complete Release", () => {
    const workflow = read(workflowPath);

    expect(workflow.match(/release-publication-policy\.ts/gu)).toHaveLength(2);
    expect(workflow.match(/--existing/gu)).toHaveLength(2);
    expect(workflow.match(/--published/gu)).toHaveLength(2);
    expect(workflow.match(/npm view .* versions --json/gu)).toHaveLength(2);
    expect(workflow).toContain("npm latest state differs from monotonic release policy");
    expect(workflow).toContain('"--latest=${RELEASE_LATEST}"');
    expect(workflow).not.toContain('--target "$GITHUB_SHA"');
    expect(workflow).not.toContain("targetCommitish");
    expect(workflow).toContain("existing GitHub Release contains unexpected assets");
    expect(workflow).toContain("digest: asset.digest");
    expect(workflow).toContain("size: asset.size");
    expect(workflow).toContain("final GitHub Release does not match the accepted artifact set");
  });

  it("documents approval, failure, and the independent-product boundary", () => {
    const guide = read(guidePath);

    expect(guide).toContain("required reviewer");
    expect(guide).toContain("Do not add\n`NPM_TOKEN`");
    expect(guide).toContain("Require two-factor authentication and\n   disallow tokens");
    expect(guide).toContain("only trusted publisher");
    expect(guide).toContain("Failure and retry policy");
    expect(guide).toContain("Rollback");
    expect(guide).toContain("does not publish or retire the Python/PyPI");
    expect(guide).toContain(
      "T54's Python production service and PyPI release line remain independent",
    );
  });
});
