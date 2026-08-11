import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";

// @ts-expect-error The package lifecycle helper is an intentionally untyped Node module.
import * as skillTarballInput from "../scripts/skill-tarball-input.mjs";

const {
  assertSkillTarballUnchanged,
  resolveRetainedSkillTarball,
  selectSkillTarball,
} = skillTarballInput;

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-skill-tarball-input-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("skill tarball input", () => {
  it("selects and validates an ordinary npm pack result", () => {
    const pack = vi.fn(() => JSON.stringify([
      {
        filename: "agent-commons-0.5.0-alpha.3.tgz",
        files: [
          {path: "skill/SKILL.md"},
          {path: "skill/cline-rule.md"},
          {path: "dist/cli/command-manifest.json"},
          {path: "dist/cli/typescript-command-manifest.json"},
        ],
        name: "agent-commons",
        version: "0.5.0-alpha.3",
      },
    ]));

    const selected = selectSkillTarball({
      pack,
      packDirectory: "/tmp/pack-output",
      retainedTarball: null,
    });

    expect(pack).toHaveBeenCalledOnce();
    expect(selected).toMatchObject({
      candidate: null,
      digest: null,
      manifest: {name: "agent-commons", version: "0.5.0-alpha.3"},
      tarball: "/tmp/pack-output/agent-commons-0.5.0-alpha.3.tgz",
    });
    expect(() => assertSkillTarballUnchanged(selected)).not.toThrow();
  });

  it("retains, selects, and rechecks an immutable release candidate", () => {
    const root = temporaryDirectory();
    const packageRoot = join(root, "source", "packages", "agent-commons");
    const candidateRoot = join(root, "candidate");
    mkdirSync(packageRoot, {recursive: true});
    mkdirSync(candidateRoot);
    writeFileSync(
      join(packageRoot, "package.json"),
      `${JSON.stringify({name: "agent-commons", version: "0.5.0-alpha.3"})}\n`,
    );
    const filename = "agent-commons-0.5.0-alpha.3.tgz";
    const tarball = join(candidateRoot, filename);
    const bytes = Buffer.from("retained candidate\n");
    const digest = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(tarball, bytes);
    writeFileSync(join(candidateRoot, "SHA256SUMS"), `${digest}  ${filename}\n`);
    writeFileSync(
      join(candidateRoot, "RELEASE-CANDIDATE.json"),
      `${JSON.stringify({
        package: "agent-commons@0.5.0-alpha.3",
        schema_version: 1,
        source: {
          commit: "a".repeat(40),
          lockfile_sha256: "b".repeat(64),
          tree: "c".repeat(40),
        },
        tarball: {bytes: bytes.length, name: filename, sha256: digest},
      })}\n`,
    );

    const retained = resolveRetainedSkillTarball(packageRoot, tarball);
    const pack = vi.fn(() => "must not be called");
    const selected = selectSkillTarball({
      pack,
      packDirectory: join(root, "pack"),
      retainedTarball: retained,
    });

    expect(pack).not.toHaveBeenCalled();
    expect(selected).toBe(retained);
    expect(selected).toMatchObject({
      digest,
      manifest: {filename, name: "agent-commons", version: "0.5.0-alpha.3"},
      tarball: realpathSync(tarball),
    });
    expect(() => assertSkillTarballUnchanged(selected)).not.toThrow();

    writeFileSync(tarball, "changed candidate\n");
    expect(() => assertSkillTarballUnchanged(selected)).toThrow(/changed during M7/u);
  });
});
