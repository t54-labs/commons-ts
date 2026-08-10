import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {afterEach, describe, expect, it} from "vitest";
import {
  assertReleaseCandidateMatchesRepository,
  captureFileEvidence,
  captureRepositoryEvidence,
  verifyReleaseCandidate,
} from "../src/testing/evidence-identity.js";

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-evidence-identity-"));
  temporaryRoots.push(root);
  return root;
}

function git(root: string, ...argv: string[]): void {
  const result = spawnSync("git", ["-C", root, ...argv], {encoding: "utf8"});
  if (result.status !== 0) throw new Error(result.stderr);
}

function committedRepository(): string {
  const root = temporaryRoot();
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "user.name", "Fixture User");
  writeFileSync(join(root, "package-lock.json"), "{\"lockfileVersion\":3}\n");
  writeFileSync(join(root, "tracked.txt"), "tracked\n");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "fixture");
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, {force: true, recursive: true});
});

describe("release evidence identity", () => {
  it("binds evidence to a clean commit, tree, and lockfile", () => {
    const root = committedRepository();
    const evidence = captureRepositoryEvidence(root);
    expect(evidence).toMatchObject({clean: true});
    expect(evidence.commit).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(evidence.tree).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(evidence.lockfile_sha256).toMatch(/^[a-f0-9]{64}$/u);

    writeFileSync(join(root, "tracked.txt"), "dirty\n");
    expect(() => captureRepositoryEvidence(root)).toThrow("clean committed worktree");
    expect(captureRepositoryEvidence(root, {requireClean: false}).clean).toBe(false);
  });

  it("captures only regular repository-contained runtime files", () => {
    const root = committedRepository();
    const dist = join(root, "dist");
    mkdirSync(dist);
    const entrypoint = join(dist, "commons.js");
    writeFileSync(entrypoint, "export {};\n");
    expect(captureFileEvidence(entrypoint, root)).toEqual({
      bytes: 11,
      relative_path: "dist/commons.js",
      sha256: createHash("sha256").update("export {};\n").digest("hex"),
    });
    expect(() => captureFileEvidence(join(root, "..", "outside"), root)).toThrow(
      "contained by the repository",
    );
  });

  it("accepts only a retained tarball bound by its one-entry SHA256SUMS", () => {
    const root = temporaryRoot();
    const tarball = join(root, "agent-commons-0.5.0-alpha.0.tgz");
    const content = "candidate bytes\n";
    writeFileSync(tarball, content);
    const digest = createHash("sha256").update(content).digest("hex");
    writeFileSync(join(root, "SHA256SUMS"), `${digest}  ${tarball.split("/").at(-1)!}\n`);
    const source = {
      commit: "a".repeat(40),
      lockfile_sha256: "b".repeat(64),
      tree: "c".repeat(40),
    };
    writeFileSync(
      join(root, "RELEASE-CANDIDATE.json"),
      `${JSON.stringify({
        schema_version: 1,
        package: "agent-commons@0.5.0-alpha.0",
        source,
        tarball: {
          bytes: Buffer.byteLength(content),
          name: "agent-commons-0.5.0-alpha.0.tgz",
          sha256: digest,
        },
      })}\n`,
    );
    expect(verifyReleaseCandidate(tarball).evidence).toEqual({
      bytes: Buffer.byteLength(content),
      checksum_manifest: "SHA256SUMS",
      identity_manifest: "RELEASE-CANDIDATE.json",
      name: "agent-commons-0.5.0-alpha.0.tgz",
      package: "agent-commons@0.5.0-alpha.0",
      sha256: digest,
      source,
    });
    expect(() =>
      assertReleaseCandidateMatchesRepository(verifyReleaseCandidate(tarball).evidence, {
        clean: true,
        ...source,
      })).not.toThrow();
    expect(() =>
      assertReleaseCandidateMatchesRepository(verifyReleaseCandidate(tarball).evidence, {
        clean: true,
        ...source,
        tree: "d".repeat(40),
      })).toThrow("current committed repository state");

    writeFileSync(tarball, "mutated\n");
    expect(() => verifyReleaseCandidate(tarball)).toThrow("checksum does not match");
  });

  it("rejects symlinked release candidates", () => {
    const root = temporaryRoot();
    const target = join(root, "target.tgz");
    const tarball = join(root, "agent-commons-0.5.0-alpha.0.tgz");
    writeFileSync(target, "candidate\n");
    symlinkSync(target, tarball);
    writeFileSync(join(root, "SHA256SUMS"), `${"0".repeat(64)}  agent-commons-0.5.0-alpha.0.tgz\n`);
    writeFileSync(join(root, "RELEASE-CANDIDATE.json"), "{}\n");
    expect(() => verifyReleaseCandidate(tarball)).toThrow("regular file");
  });
});
