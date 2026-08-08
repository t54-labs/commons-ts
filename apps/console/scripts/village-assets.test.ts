import {createHash} from "node:crypto";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {buildLayeredAssets, layeredSpriteBounds} from "./village/build-layered-assets.ts";
import {buildObjectAtlas} from "./village/build-object-atlas.ts";
import {buildWalkSheets} from "./village/build-walk-sheets.ts";
import {segmentIsWalkable} from "./village/geometry.ts";
import {alphaHash, loadRgba, resizeNearest, rgbaHash, type RgbaImage} from "./village/image.ts";
import {renderLayeredDebug} from "./village/render-layered-debug.ts";
import {renderLevelDebug} from "./village/render-level-debug.ts";

const consoleRoot = fileURLToPath(new URL("../", import.meta.url));
const publicVillage = join(consoleRoot, "public", "village");
const sourceDirectory = join(consoleRoot, "assets-source", "village");

interface BaselineImage {
  width: number;
  height: number;
  rgbaSha256: string;
  alphaSha256: string;
}

interface SourceManifest {
  schemaVersion: number;
  sourceCommit: string;
  files: Record<string, string>;
  publicInputs: Record<string, string>;
  baselineOutputImages: Record<string, BaselineImage>;
  baselineOutputFiles: Record<string, string>;
}

const sourceManifest = JSON.parse(
  readFileSync(join(sourceDirectory, "source-manifest.json"), "utf8"),
) as SourceManifest;
let temporaryRoot = "";
let generatedLayered = "";
let generatedObjects = "";
let generatedWalk = "";
let repeatedLayered = "";
let repeatedObjects = "";
let repeatedWalk = "";
let layeredDebug: RgbaImage;
let levelDebug: RgbaImage;
let atlasResult: Awaited<ReturnType<typeof buildObjectAtlas>>;

async function expectImagesEqual(actualPath: string, expectedPath: string): Promise<void> {
  const actual = await loadRgba(actualPath);
  const expected = await loadRgba(expectedPath);
  expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
  expect(alphaHash(actual)).toBe(alphaHash(expected));
  expect(rgbaHash(actual)).toBe(rgbaHash(expected));
}

async function expectImageMatchesBaseline(
  path: string,
  expected: BaselineImage,
  label: string,
): Promise<void> {
  const actual = await loadRgba(path);
  expect([actual.width, actual.height], label).toEqual([expected.width, expected.height]);
  expect(alphaHash(actual), label).toBe(expected.alphaSha256);
  expect(rgbaHash(actual), label).toBe(expected.rgbaSha256);
}

function fileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

beforeAll(async () => {
  temporaryRoot = mkdtempSync(join(tmpdir(), "commons-village-assets-test-"));
  generatedLayered = join(temporaryRoot, "layered-v3");
  generatedObjects = join(temporaryRoot, "objects");
  generatedWalk = join(temporaryRoot, "walk");
  repeatedLayered = join(temporaryRoot, "repeat", "layered-v3");
  repeatedObjects = join(temporaryRoot, "repeat", "objects");
  repeatedWalk = join(temporaryRoot, "repeat", "walk");
  await buildLayeredAssets({outputDirectory: generatedLayered});
  atlasResult = await buildObjectAtlas({outputDirectory: generatedObjects});
  await buildWalkSheets({outputDirectory: generatedWalk});
  await buildLayeredAssets({outputDirectory: repeatedLayered});
  await buildObjectAtlas({outputDirectory: repeatedObjects});
  await buildWalkSheets({outputDirectory: repeatedWalk});
  layeredDebug = await renderLayeredDebug({
    outputPath: join(temporaryRoot, "village-layered-debug.png"),
  });
  levelDebug = await renderLevelDebug({
    outputPath: join(temporaryRoot, "village-level-debug.png"),
  });
}, 30_000);

afterAll(() => {
  if (temporaryRoot) rmSync(temporaryRoot, {force: true, recursive: true});
});

describe("deterministic village asset pipeline", () => {
  it("keeps every generator input pinned to the frozen baseline", () => {
    expect(sourceManifest.schemaVersion).toBe(2);
    expect(sourceManifest.sourceCommit).toBe("88fafd0063ecfb66eb8230ffeafa5cbefa2df353");
    for (const [path, expected] of Object.entries(sourceManifest.files)) {
      const actual = createHash("sha256")
        .update(readFileSync(join(sourceDirectory, path)))
        .digest("hex");
      expect(actual, path).toBe(expected);
    }
    for (const [path, expected] of Object.entries(sourceManifest.publicInputs)) {
      expect(fileHash(join(consoleRoot, "public", path)), path).toBe(expected);
    }
  });

  it("matches independent Python image and metadata baselines", async () => {
    for (const [path, expected] of Object.entries(sourceManifest.baselineOutputImages)) {
      await expectImageMatchesBaseline(join(temporaryRoot, path), expected, `generated ${path}`);
      await expectImageMatchesBaseline(join(publicVillage, path), expected, `committed ${path}`);
    }
    for (const [path, expected] of Object.entries(sourceManifest.baselineOutputFiles)) {
      expect(fileHash(join(temporaryRoot, path)), `generated ${path}`).toBe(expected);
      expect(fileHash(join(publicVillage, path)), `committed ${path}`).toBe(expected);
    }
  });

  it("emits byte-identical PNG and metadata files on repeated runs", () => {
    for (const name of Object.keys(layeredSpriteBounds)) {
      expect(fileHash(join(generatedLayered, `${name}.png`))).toBe(
        fileHash(join(repeatedLayered, `${name}.png`)),
      );
    }
    for (let index = 0; index < 12; index += 1) {
      const filename = `agent-${String(index).padStart(2, "0")}.png`;
      expect(fileHash(join(generatedWalk, filename))).toBe(fileHash(join(repeatedWalk, filename)));
    }
    expect(fileHash(join(generatedObjects, "atlas.png"))).toBe(
      fileHash(join(repeatedObjects, "atlas.png")),
    );
    expect(fileHash(join(generatedObjects, "atlas.json"))).toBe(
      fileHash(join(repeatedObjects, "atlas.json")),
    );
  });

  it("reproduces every Pillow chroma sprite pixel and alpha value", async () => {
    for (const name of Object.keys(layeredSpriteBounds)) {
      await expectImagesEqual(
        join(generatedLayered, `${name}.png`),
        join(publicVillage, "layered-v3", `${name}.png`),
      );
    }
  });

  it("reproduces every walk-sheet frame pixel and alpha value", async () => {
    for (let index = 0; index < 12; index += 1) {
      const filename = `agent-${String(index).padStart(2, "0")}.png`;
      await expectImagesEqual(
        join(generatedWalk, filename),
        join(publicVillage, "walk", filename),
      );
    }
  });

  it("reproduces the object atlas metadata, masks, and packed pixels", async () => {
    await expectImagesEqual(
      join(generatedObjects, "atlas.png"),
      join(publicVillage, "objects", "atlas.png"),
    );
    expect(readFileSync(join(generatedObjects, "atlas.json"), "utf8")).toBe(
      readFileSync(join(publicVillage, "objects", "atlas.json"), "utf8"),
    );
    expect(Object.keys(atlasResult.data.frames).length).toBe(atlasResult.level.objects.length);
    expect(
      segmentIsWalkable(atlasResult.level, [660, 430], [610, 485]),
    ).toBe(true);
    expect(
      segmentIsWalkable(atlasResult.level, [380, 170], [380, 330]),
    ).toBe(false);
  });

  it("matches the approved deterministic debug-render goldens", async () => {
    const layeredPreview = resizeNearest(layeredDebug, 836, 471);
    const levelPreview = resizeNearest(levelDebug, 836, 471);
    const expectedLayered = await loadRgba(
      join(consoleRoot, "assets-golden", "village", "village-layered-debug.png"),
    );
    const expectedLevel = await loadRgba(
      join(consoleRoot, "assets-golden", "village", "village-level-debug.png"),
    );
    expect(rgbaHash(layeredPreview)).toBe(rgbaHash(expectedLayered));
    expect(alphaHash(layeredPreview)).toBe(alphaHash(expectedLayered));
    expect(rgbaHash(levelPreview)).toBe(rgbaHash(expectedLevel));
    expect(alphaHash(levelPreview)).toBe(alphaHash(expectedLevel));
  });
});
