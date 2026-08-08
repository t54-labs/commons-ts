import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {
  alphaBounds,
  compositeImage,
  createRgbaImage,
  cropImage,
  loadRgba,
  mirrorHorizontal,
  resizeNearest,
  roundHalfEven,
  savePng,
  type RgbaImage,
} from "./image.ts";

const consoleRoot = fileURLToPath(new URL("../../", import.meta.url));
const rows = 3;
const columns = 4;
const agentCount = rows * columns;
const frameWidth = 64;
const frameHeight = 80;
const contentWidth = 56;
const contentHeight = 72;
const directions = ["down", "left", "right", "up"] as const;

export interface WalkSheetBuildOptions {
  frontDirectory?: string;
  leftAtlasPath?: string;
  upAtlasPath?: string;
  outputDirectory?: string;
}

export function normalizeSprite(sprite: RgbaImage): RgbaImage {
  const bounds = alphaBounds(sprite);
  if (!bounds) throw new Error("sprite has no visible pixels");
  const cropped = cropImage(
    sprite,
    bounds[0],
    bounds[1],
    bounds[2] - bounds[0],
    bounds[3] - bounds[1],
  );
  const scale = Math.min(contentWidth / cropped.width, contentHeight / cropped.height);
  const width = Math.max(1, roundHalfEven(cropped.width * scale));
  const height = Math.max(1, roundHalfEven(cropped.height * scale));
  const normalized = resizeNearest(cropped, width, height);
  const frame = createRgbaImage(frameWidth, frameHeight);
  compositeImage(
    frame,
    normalized,
    Math.floor((frameWidth - width) / 2),
    frameHeight - height - 2,
  );
  return frame;
}

export function splitAtlas(atlas: RgbaImage): RgbaImage[] {
  const sprites: RgbaImage[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const left = roundHalfEven((column * atlas.width) / columns);
      const right = roundHalfEven(((column + 1) * atlas.width) / columns);
      const top = roundHalfEven((row * atlas.height) / rows);
      const bottom = roundHalfEven(((row + 1) * atlas.height) / rows);
      sprites.push(normalizeSprite(cropImage(atlas, left, top, right - left, bottom - top)));
    }
  }
  return sprites;
}

export function walkFrames(base: RgbaImage, sideView: boolean): RgbaImage[] {
  const bounds = alphaBounds(base);
  if (!bounds) return Array.from({length: 4}, () => ({...base, data: new Uint8Array(base.data)}));
  const [left, top, right, bottom] = bounds;
  const center = Math.floor((left + right) / 2);
  const legTop = Math.max(top + 16, bottom - 21);
  const overlap = 2;
  const upper = cropImage(base, 0, 0, frameWidth, legTop + overlap);
  const leftLeg = cropImage(base, 0, legTop - overlap, center + overlap, frameHeight - legTop + overlap);
  const rightLeg = cropImage(
    base,
    center - overlap,
    legTop - overlap,
    frameWidth - center + overlap,
    frameHeight - legTop + overlap,
  );
  const poses = [
    [0, 0, 0, 0, 0],
    [-1, -1, 1, 1, -2],
    [-2, 0, -1, 0, -1],
    [-1, -1, -2, 1, 1],
  ] as const;
  return poses.map(([bodyY, leftX, leftY, rightX, rightY], frameIndex) => {
    const frame = createRgbaImage(frameWidth, frameHeight);
    const bodyX = sideView && (frameIndex === 1 || frameIndex === 3) ? frameIndex - 2 : 0;
    compositeImage(frame, upper, bodyX, bodyY);
    compositeImage(frame, leftLeg, leftX + bodyX, legTop - overlap + leftY);
    compositeImage(
      frame,
      rightLeg,
      center - overlap + rightX + bodyX,
      legTop - overlap + rightY,
    );
    return frame;
  });
}

export function buildWalkSheet(front: RgbaImage, left: RgbaImage, up: RgbaImage): RgbaImage {
  const directionSources = {
    down: front,
    left,
    right: mirrorHorizontal(left),
    up,
  };
  const sheet = createRgbaImage(frameWidth * 4, frameHeight * directions.length);
  directions.forEach((direction, row) => {
    const frames = walkFrames(directionSources[direction], direction === "left" || direction === "right");
    frames.forEach((frame, column) => {
      compositeImage(sheet, frame, column * frameWidth, row * frameHeight);
    });
  });
  return sheet;
}

export async function buildWalkSheets(
  options: WalkSheetBuildOptions = {},
): Promise<readonly RgbaImage[]> {
  const frontDirectory =
    options.frontDirectory ?? join(consoleRoot, "public", "village", "agents");
  const leftAtlasPath =
    options.leftAtlasPath ?? join(consoleRoot, "assets-source", "village", "agents-left.png");
  const upAtlasPath =
    options.upAtlasPath ?? join(consoleRoot, "assets-source", "village", "agents-up.png");
  const outputDirectory =
    options.outputDirectory ?? join(consoleRoot, "public", "village", "walk");
  const leftSprites = splitAtlas(await loadRgba(leftAtlasPath));
  const upSprites = splitAtlas(await loadRgba(upAtlasPath));
  const sheets: RgbaImage[] = [];
  for (let index = 0; index < agentCount; index += 1) {
    const filename = `agent-${String(index).padStart(2, "0")}.png`;
    const front = await loadRgba(join(frontDirectory, filename));
    const sheet = buildWalkSheet(front, leftSprites[index]!, upSprites[index]!);
    await savePng(sheet, join(outputDirectory, filename));
    sheets.push(sheet);
  }
  return sheets;
}
