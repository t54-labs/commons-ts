import {createHash} from "node:crypto";
import {writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {mkdtempSync, rmSync} from "node:fs";
import {afterEach, describe, expect, it} from "vitest";
import {
  linuxCleanRoomDockerArguments,
  readCleanRoomCandidate,
} from "../src/run-linux-clean-room.ts";

const directories: string[] = [];

function fixture(): {candidate: ReturnType<typeof readCleanRoomCandidate>; harness: string; root: string} {
  const root = mkdtempSync(join(tmpdir(), "commons-linux-clean-room-test-"));
  directories.push(root);
  const filename = "agent-commons-0.5.0-alpha.0.tgz";
  const tarball = Buffer.from("exact candidate\n");
  const digest = createHash("sha256").update(tarball).digest("hex");
  writeFileSync(join(root, filename), tarball);
  writeFileSync(join(root, "SHA256SUMS"), `${digest}  ${filename}\n`);
  writeFileSync(join(root, "RELEASE-CANDIDATE.json"), `${JSON.stringify({
    schema_version: 1,
    package: "agent-commons@0.5.0-alpha.0",
    source: {commit: "a".repeat(40), lockfile_sha256: "b".repeat(64), tree: "c".repeat(40)},
    tarball: {bytes: tarball.length, name: filename, sha256: digest},
  })}\n`);
  const harness = join(root, "adopter.mjs");
  writeFileSync(harness, "process.stdout.write('{}\\n');\n");
  return {candidate: readCleanRoomCandidate(root), harness, root};
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, {force: true, recursive: true});
});

describe("Linux clean-room acceptance", () => {
  it("binds the exact candidate and mounts no source checkout", () => {
    const values = fixture();
    const args = linuxCleanRoomDockerArguments(
      values.candidate,
      values.harness,
      "linux/amd64",
    );
    expect(args).toContain("linux/amd64");
    expect(args).toContain(
      "node:24.14.0-bookworm-slim@sha256:4bd6219054c8bebcd26a66bfd8ca0bd6e1024b4b97474c59bb7ee3bbcbef4fe8",
    );
    expect(args).toContain(
      `type=bind,src=${values.candidate.directory},dst=/candidate,readonly`,
    );
    expect(args).toContain(
      `type=bind,src=${values.harness},dst=/harness/adopter-workflow-runner.mjs,readonly`,
    );
    expect(args.filter((value) => value.startsWith("type=bind,"))).toHaveLength(2);
    expect(args.join("\n")).toContain("source_checkout_mounted: false");
    expect(args.join("\n")).toContain(values.candidate.sha256);
  });

  it("rejects a candidate whose checksum changed", () => {
    const values = fixture();
    writeFileSync(values.candidate.path, "tampered\n");
    expect(() => readCleanRoomCandidate(values.root)).toThrow("checksum differs");
  });
});
