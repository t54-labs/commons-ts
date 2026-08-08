import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {
  alphaBounds,
  cropImage,
  loadRgba,
  resizeNearest,
  roundHalfEven,
  savePng,
  type RgbaImage,
} from "./image.ts";

const consoleRoot = fileURLToPath(new URL("../../", import.meta.url));

export const layeredSpriteBounds = {
  "workstation-warm": [250, 205],
  "workstation-light": [250, 205],
  "workstation-dark": [250, 205],
  "storage-tech": [250, 125],
  "storage-studio": [270, 130],
  "central-garden": [260, 210],
  "path-lamp": [64, 120],
} as const;

export interface LayeredAssetBuildOptions {
  sourceDirectory?: string;
  outputDirectory?: string;
}

function median(values: readonly number[]): number {
  const ordered = values.toSorted((left, right) => left - right);
  const middle = Math.floor(ordered.length / 2);
  if (ordered.length % 2 === 1) return ordered[middle]!;
  return (ordered[middle - 1]! + ordered[middle]!) / 2;
}

export function sampleKey(image: RgbaImage): readonly [number, number, number] {
  const samples: [number, number, number][] = [];
  const margin = Math.max(2, Math.floor(Math.min(image.width, image.height) / 80));
  const xStep = Math.max(1, Math.floor(image.width / 64));
  const yStep = Math.max(1, Math.floor(image.height / 64));
  const sample = (x: number, y: number): void => {
    const offset = (y * image.width + x) * 4;
    samples.push([image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!]);
  };
  for (const y of [
    ...Array.from({length: margin}, (_, index) => index),
    ...Array.from({length: margin}, (_, index) => image.height - margin + index),
  ]) {
    for (let x = 0; x < image.width; x += xStep) sample(x, y);
  }
  for (const x of [
    ...Array.from({length: margin}, (_, index) => index),
    ...Array.from({length: margin}, (_, index) => image.width - margin + index),
  ]) {
    for (let y = 0; y < image.height; y += yStep) sample(x, y);
  }
  return [
    Math.trunc(median(samples.map((sampleValue) => sampleValue[0]))),
    Math.trunc(median(samples.map((sampleValue) => sampleValue[1]))),
    Math.trunc(median(samples.map((sampleValue) => sampleValue[2]))),
  ];
}

export function removeChroma(image: RgbaImage): RgbaImage {
  const key = sampleKey(image);
  const output: RgbaImage = {
    width: image.width,
    height: image.height,
    data: new Uint8Array(image.width * image.height * 4),
  };
  for (let offset = 0; offset < image.data.length; offset += 4) {
    let red = image.data[offset]!;
    const green = image.data[offset + 1]!;
    let blue = image.data[offset + 2]!;
    const distance = Math.sqrt(
      (red - key[0]) ** 2 + (green - key[1]) ** 2 + (blue - key[2]) ** 2,
    );
    const alpha =
      distance <= 18
        ? 0
        : distance >= 76
          ? 255
          : roundHalfEven(((distance - 18) / 58) * 255);
    if (alpha < 255) {
      const magentaExcess = Math.max(0, Math.min(red, blue) - green);
      const correction = roundHalfEven(magentaExcess * (1 - alpha / 255));
      red = Math.max(0, red - correction);
      blue = Math.max(0, blue - correction);
    }
    output.data[offset] = red;
    output.data[offset + 1] = green;
    output.data[offset + 2] = blue;
    output.data[offset + 3] = alpha;
  }
  return output;
}

export function trimAndResize(
  image: RgbaImage,
  bounds: readonly [number, number],
): RgbaImage {
  const crop = alphaBounds(image);
  if (!crop) throw new Error("Generated sprite contains no opaque pixels");
  const trimmed = cropImage(image, crop[0], crop[1], crop[2] - crop[0], crop[3] - crop[1]);
  const scale = Math.min(bounds[0] / trimmed.width, bounds[1] / trimmed.height);
  const width = Math.max(1, roundHalfEven(trimmed.width * scale));
  const height = Math.max(1, roundHalfEven(trimmed.height * scale));
  return resizeNearest(trimmed, width, height);
}

export function validateLayeredSprite(name: string, sprite: RgbaImage): void {
  let transparent = 0;
  for (let offset = 3; offset < sprite.data.length; offset += 4) {
    if (sprite.data[offset] === 0) transparent += 1;
  }
  if (transparent / (sprite.width * sprite.height) < 0.08) {
    throw new Error(`${name} still contains an opaque rectangular background`);
  }
  const corners = [
    3,
    (sprite.width - 1) * 4 + 3,
    ((sprite.height - 1) * sprite.width) * 4 + 3,
    (sprite.height * sprite.width - 1) * 4 + 3,
  ];
  if (corners.some((offset) => sprite.data[offset] !== 0)) {
    throw new Error(`${name} must keep transparent corners`);
  }
}

export async function buildLayeredAssets(
  options: LayeredAssetBuildOptions = {},
): Promise<ReadonlyMap<string, RgbaImage>> {
  const sourceDirectory =
    options.sourceDirectory ?? join(consoleRoot, "assets-source", "village", "layered-v3");
  const outputDirectory =
    options.outputDirectory ?? join(consoleRoot, "public", "village", "layered-v3");
  const generated = new Map<string, RgbaImage>();
  for (const [name, bounds] of Object.entries(layeredSpriteBounds)) {
    const source = await loadRgba(join(sourceDirectory, `${name}-chroma.png`));
    const sprite = trimAndResize(removeChroma(source), bounds);
    validateLayeredSprite(name, sprite);
    await savePng(sprite, join(outputDirectory, `${name}.png`));
    generated.set(name, sprite);
  }
  return generated;
}
