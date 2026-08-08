import {readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {
  applyPolygonAlpha,
  compositeImage,
  createRgbaImage,
  cropImage,
  loadRgba,
  savePng,
  type RgbaImage,
} from "./image.ts";
import {validateAtlasLevel, type AtlasLevel, type AtlasObjectConfig} from "./geometry.ts";
import {stableJson} from "./stable-json.ts";

const consoleRoot = fileURLToPath(new URL("../../", import.meta.url));
const atlasMaximumWidth = 1024;
const atlasPadding = 2;

interface ExtractedObject {
  config: AtlasObjectConfig;
  image: RgbaImage;
}

export interface AtlasFrame {
  frame: {x: number; y: number; w: number; h: number};
  rotated: false;
  trimmed: false;
  spriteSourceSize: {x: 0; y: 0; w: number; h: number};
  sourceSize: {w: number; h: number};
}

export interface AtlasData {
  frames: Record<string, AtlasFrame>;
  meta: {
    app: string;
    version: string;
    image: string;
    format: string;
    size: {w: number; h: number};
    scale: string;
  };
}

export interface ObjectAtlasBuildOptions {
  levelPath?: string;
  mapPath?: string;
  outputDirectory?: string;
}

export async function loadAtlasLevel(path: string): Promise<AtlasLevel> {
  return JSON.parse(await readFile(path, "utf8")) as AtlasLevel;
}

export function extractObjects(level: AtlasLevel, source: RgbaImage): ExtractedObject[] {
  return level.objects.map((config) => {
    const [cropX, cropY, width, height] = config.crop;
    const cutout = cropImage(source, cropX, cropY, width, height);
    return {config, image: applyPolygonAlpha(cutout, config.mask_polygons)};
  });
}

export function packObjects(objects: readonly ExtractedObject[]): {
  atlas: RgbaImage;
  data: AtlasData;
} {
  const placements: {object: ExtractedObject; x: number; y: number}[] = [];
  let cursorX = atlasPadding;
  let cursorY = atlasPadding;
  let rowHeight = 0;
  let usedWidth = 0;
  for (const object of objects) {
    if (
      cursorX + object.image.width + atlasPadding > atlasMaximumWidth &&
      cursorX > atlasPadding
    ) {
      cursorX = atlasPadding;
      cursorY += rowHeight + atlasPadding;
      rowHeight = 0;
    }
    placements.push({object, x: cursorX, y: cursorY});
    cursorX += object.image.width + atlasPadding;
    rowHeight = Math.max(rowHeight, object.image.height);
    usedWidth = Math.max(usedWidth, cursorX);
  }
  const width = Math.min(atlasMaximumWidth, Math.max(2, usedWidth + atlasPadding));
  const height = cursorY + rowHeight + atlasPadding;
  const atlas = createRgbaImage(width, height);
  const frames: Record<string, AtlasFrame> = {};
  for (const placement of placements) {
    const {object, x, y} = placement;
    compositeImage(atlas, object.image, x, y);
    const frame = {x, y, w: object.image.width, h: object.image.height};
    frames[object.config.id] = {
      frame,
      rotated: false,
      trimmed: false,
      spriteSourceSize: {x: 0, y: 0, w: frame.w, h: frame.h},
      sourceSize: {w: frame.w, h: frame.h},
    };
  }
  return {
    atlas,
    data: {
      frames,
      meta: {
        app: "Commons village object-atlas builder",
        version: "1",
        image: "atlas.png",
        format: "RGBA8888",
        size: {w: width, h: height},
        scale: "1",
      },
    },
  };
}

export async function buildObjectAtlas(
  options: ObjectAtlasBuildOptions = {},
): Promise<{atlas: RgbaImage; data: AtlasData; level: AtlasLevel}> {
  const levelPath =
    options.levelPath ?? join(consoleRoot, "assets-source", "village", "level.json");
  const mapPath =
    options.mapPath ?? join(consoleRoot, "public", "village", "commons-village-map-v2.png");
  const outputDirectory =
    options.outputDirectory ?? join(consoleRoot, "public", "village", "objects");
  const level = await loadAtlasLevel(levelPath);
  validateAtlasLevel(level);
  const source = await loadRgba(mapPath);
  if (source.width !== level.map.width || source.height !== level.map.height) {
    throw new Error(
      `Village map is ${String(source.width)}x${String(source.height)}, ` +
        `expected ${String(level.map.width)}x${String(level.map.height)}`,
    );
  }
  const {atlas, data} = packObjects(extractObjects(level, source));
  await savePng(atlas, join(outputDirectory, "atlas.png"));
  await writeFile(join(outputDirectory, "atlas.json"), stableJson(data), "utf8");
  return {atlas, data, level};
}
