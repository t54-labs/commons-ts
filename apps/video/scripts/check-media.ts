import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import sharp from "sharp";

interface MediaEntry {
  sha256: string;
  bytes: number;
  mediaType: "audio/mp4" | "image/png";
  durationSeconds?: number;
  width?: number;
  height?: number;
}

interface MediaManifest {
  schemaVersion: number;
  sourceCommit: string;
  files: Record<string, MediaEntry>;
}

const videoRoot = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(
  readFileSync(join(videoRoot, "media-manifest.json"), "utf8"),
) as MediaManifest;

assert.equal(manifest.schemaVersion, 1);
assert.equal(manifest.sourceCommit, "88fafd0063ecfb66eb8230ffeafa5cbefa2df353");
assert.deepEqual(Object.keys(manifest.files).sort(), [
  "public/commons-bed.m4a",
  "public/commons-console-overview.png",
]);

for (const [relativePath, expected] of Object.entries(manifest.files)) {
  const data = readFileSync(join(videoRoot, relativePath));
  assert.equal(data.byteLength, expected.bytes, `${relativePath} byte length`);
  assert.equal(
    createHash("sha256").update(data).digest("hex"),
    expected.sha256,
    `${relativePath} SHA-256`,
  );

  if (expected.mediaType === "audio/mp4") {
    assert.equal(data.subarray(4, 8).toString("ascii"), "ftyp", `${relativePath} MP4 marker`);
    assert.equal(data.subarray(8, 12).toString("ascii"), "M4A ", `${relativePath} M4A brand`);
    assert.equal(expected.durationSeconds, 55, `${relativePath} reviewed duration`);
    continue;
  }

  const metadata = await sharp(data).metadata();
  assert.equal(metadata.format, "png", `${relativePath} format`);
  assert.equal(metadata.width, expected.width, `${relativePath} width`);
  assert.equal(metadata.height, expected.height, `${relativePath} height`);
}

process.stdout.write("Pinned Remotion media inputs are intact.\n");
