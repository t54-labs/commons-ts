import {createHash} from "node:crypto";
import {mkdir} from "node:fs/promises";
import {dirname} from "node:path";
import sharp from "sharp";
import {pointInPolygon, type Point} from "./geometry.ts";

export type Rgba = readonly [number, number, number, number];

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export function createRgbaImage(width: number, height: number, color: Rgba = [0, 0, 0, 0]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  if (color.some((channel) => channel !== 0)) {
    for (let offset = 0; offset < data.length; offset += 4) {
      data[offset] = color[0];
      data[offset + 1] = color[1];
      data[offset + 2] = color[2];
      data[offset + 3] = color[3];
    }
  }
  return {width, height, data};
}

export async function loadRgba(path: string): Promise<RgbaImage> {
  const {data, info} = await sharp(path).ensureAlpha().raw().toBuffer({resolveWithObject: true});
  if (info.channels !== 4) throw new Error(`${path} did not decode as RGBA`);
  return {width: info.width, height: info.height, data: new Uint8Array(data)};
}

export async function savePng(image: RgbaImage, path: string): Promise<void> {
  await mkdir(dirname(path), {recursive: true});
  await sharp(Buffer.from(image.data), {
    raw: {width: image.width, height: image.height, channels: 4},
  })
    .png({adaptiveFiltering: true, compressionLevel: 9, palette: false})
    .toFile(path);
}

export function rgbaHash(image: RgbaImage): string {
  return createHash("sha256").update(image.data).digest("hex");
}

export function alphaHash(image: RgbaImage): string {
  const alpha = new Uint8Array(image.width * image.height);
  for (let index = 0; index < alpha.length; index += 1) {
    alpha[index] = image.data[index * 4 + 3]!;
  }
  return createHash("sha256").update(alpha).digest("hex");
}

export function cropImage(
  image: RgbaImage,
  left: number,
  top: number,
  width: number,
  height: number,
): RgbaImage {
  if (
    !Number.isInteger(left) ||
    !Number.isInteger(top) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    left < 0 ||
    top < 0 ||
    width < 1 ||
    height < 1 ||
    left + width > image.width ||
    top + height > image.height
  ) {
    throw new Error(`invalid crop ${left},${top},${width},${height} for ${image.width}x${image.height}`);
  }
  const result = createRgbaImage(width, height);
  for (let y = 0; y < height; y += 1) {
    const sourceStart = ((top + y) * image.width + left) * 4;
    const targetStart = y * width * 4;
    result.data.set(image.data.subarray(sourceStart, sourceStart + width * 4), targetStart);
  }
  return result;
}

export function alphaBounds(image: RgbaImage): readonly [number, number, number, number] | null {
  let left = image.width;
  let top = image.height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      if (image.data[(y * image.width + x) * 4 + 3] === 0) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
  }
  return right < left ? null : [left, top, right + 1, bottom + 1];
}

export function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction < 0.5) return floor;
  if (fraction > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

export function resizeNearest(image: RgbaImage, width: number, height: number): RgbaImage {
  if (width < 1 || height < 1) throw new Error("nearest-neighbor dimensions must be positive");
  const result = createRgbaImage(width, height);
  const horizontalScale = image.width / width;
  const verticalScale = image.height / height;
  let sourceYCoordinate = verticalScale * 0.5;
  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(image.height - 1, Math.trunc(sourceYCoordinate));
    let sourceXCoordinate = horizontalScale * 0.5;
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(image.width - 1, Math.trunc(sourceXCoordinate));
      const sourceOffset = (sourceY * image.width + sourceX) * 4;
      const targetOffset = (y * width + x) * 4;
      result.data[targetOffset] = image.data[sourceOffset]!;
      result.data[targetOffset + 1] = image.data[sourceOffset + 1]!;
      result.data[targetOffset + 2] = image.data[sourceOffset + 2]!;
      result.data[targetOffset + 3] = image.data[sourceOffset + 3]!;
      sourceXCoordinate += horizontalScale;
    }
    sourceYCoordinate += verticalScale;
  }
  return result;
}

function blendPixel(target: Uint8Array, offset: number, source: Rgba): void {
  const sourceAlpha = source[3];
  if (sourceAlpha === 0) return;
  if (sourceAlpha === 255) {
    target[offset] = source[0];
    target[offset + 1] = source[1];
    target[offset + 2] = source[2];
    target[offset + 3] = 255;
    return;
  }
  const targetAlpha = target[offset + 3]!;
  const alphaNumerator = sourceAlpha * 255 + targetAlpha * (255 - sourceAlpha);
  if (alphaNumerator === 0) return;
  for (let channel = 0; channel < 3; channel += 1) {
    const colorNumerator =
      source[channel]! * sourceAlpha * 255 +
      target[offset + channel]! * targetAlpha * (255 - sourceAlpha);
    target[offset + channel] = Math.round(colorNumerator / alphaNumerator);
  }
  target[offset + 3] = Math.round(alphaNumerator / 255);
}

export function compositeImage(
  target: RgbaImage,
  source: RgbaImage,
  left: number,
  top: number,
): void {
  for (let sourceY = 0; sourceY < source.height; sourceY += 1) {
    const targetY = top + sourceY;
    if (targetY < 0 || targetY >= target.height) continue;
    for (let sourceX = 0; sourceX < source.width; sourceX += 1) {
      const targetX = left + sourceX;
      if (targetX < 0 || targetX >= target.width) continue;
      const sourceOffset = (sourceY * source.width + sourceX) * 4;
      const targetOffset = (targetY * target.width + targetX) * 4;
      blendPixel(target.data, targetOffset, [
        source.data[sourceOffset]!,
        source.data[sourceOffset + 1]!,
        source.data[sourceOffset + 2]!,
        source.data[sourceOffset + 3]!,
      ]);
    }
  }
}

export function mirrorHorizontal(image: RgbaImage): RgbaImage {
  const result = createRgbaImage(image.width, image.height);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const sourceOffset = (y * image.width + (image.width - x - 1)) * 4;
      const targetOffset = (y * image.width + x) * 4;
      result.data.set(image.data.subarray(sourceOffset, sourceOffset + 4), targetOffset);
    }
  }
  return result;
}

export function applyPolygonAlpha(
  image: RgbaImage,
  polygons: readonly (readonly Point[])[],
): RgbaImage {
  const result = createRgbaImage(image.width, image.height);
  const mask = new Uint8Array(image.width * image.height);
  for (const polygon of polygons) drawPillowPolygonMask(mask, image.width, image.height, polygon);
  for (let index = 0; index < mask.length; index += 1) {
    if (mask[index] === 0) continue;
    const offset = index * 4;
    result.data[offset] = image.data[offset]!;
    result.data[offset + 1] = image.data[offset + 1]!;
    result.data[offset + 2] = image.data[offset + 2]!;
    result.data[offset + 3] = 255;
  }
  return result;
}

interface PillowEdge {
  x0: number;
  y0: number;
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
  dx: number;
}

function pillowEdge(start: Point, end: Point): PillowEdge {
  const [x0, y0] = start;
  const [x1, y1] = end;
  return {
    x0,
    y0,
    xmin: Math.min(x0, x1),
    ymin: Math.min(y0, y1),
    xmax: Math.max(x0, x1),
    ymax: Math.max(y0, y1),
    dx: y0 === y1 ? 0 : Math.fround(Math.fround(x1 - x0) / (y1 - y0)),
  };
}

function pillowRoundUp(value: number): number {
  return value >= 0 ? Math.floor(value + 0.5) : -Math.floor(Math.abs(value) + 0.5);
}

function pillowRoundDown(value: number): number {
  return value >= 0 ? Math.ceil(value - 0.5) : -Math.ceil(Math.abs(value) - 0.5);
}

function pillowIntersection(edge: PillowEdge, y: number): number {
  return Math.fround((y - edge.y0) * edge.dx + edge.x0);
}

function fillMaskLine(
  mask: Uint8Array,
  width: number,
  height: number,
  y: number,
  start: number,
  end: number,
): void {
  if (y < 0 || y >= height) return;
  const left = Math.max(0, start);
  const right = Math.min(width - 1, end);
  if (left > right) return;
  mask.fill(255, y * width + left, y * width + right + 1);
}

function drawPillowPolygonMask(
  mask: Uint8Array,
  width: number,
  height: number,
  polygon: readonly Point[],
): void {
  if (polygon.length === 0) return;
  const edges: PillowEdge[] = [];
  for (let index = 0; index < polygon.length - 1; index += 1) {
    const start = polygon[index]!;
    const end = polygon[index + 1]!;
    if (
      start[1] === end[1] &&
      index !== 0 &&
      start[1] === polygon[index - 1]![1]
    ) {
      const previousEdge = edges[edges.length - 1]!;
      const priorX = polygon[index - 1]![0];
      if (end[0] > start[0] && start[0] > priorX) {
        previousEdge.xmax = end[0];
        continue;
      }
      if (end[0] < start[0] && start[0] < priorX) {
        previousEdge.xmin = end[0];
        continue;
      }
    }
    edges.push(pillowEdge(start, end));
  }
  const last = polygon[polygon.length - 1]!;
  const first = polygon[0]!;
  if (last[0] !== first[0] || last[1] !== first[1]) edges.push(pillowEdge(last, first));
  if (edges.length === 0) return;

  let minimumY = height - 1;
  let maximumY = 0;
  const nonHorizontal: PillowEdge[] = [];
  for (const edge of edges) {
    minimumY = Math.min(minimumY, edge.ymin);
    maximumY = Math.max(maximumY, edge.ymax);
    if (edge.ymin === edge.ymax) {
      fillMaskLine(mask, width, height, edge.ymin, edge.xmin, edge.xmax);
    } else {
      nonHorizontal.push(edge);
    }
  }
  minimumY = Math.max(0, minimumY);
  maximumY = Math.min(height, maximumY);
  for (let y = minimumY; y <= maximumY; y += 1) {
    const intersections: number[] = [];
    for (let index = 0; index < nonHorizontal.length; index += 1) {
      const current = nonHorizontal[index]!;
      if (y < current.ymin || y > current.ymax) continue;
      let intersection = pillowIntersection(current, y);
      intersections.push(intersection);
      if (y === current.ymax && y < maximumY) {
        intersections.push(intersection);
      } else if ((y === current.ymin || y === current.ymax) && current.dx !== 0) {
        for (let priorIndex = 0; priorIndex < index; priorIndex += 1) {
          const other = nonHorizontal[priorIndex]!;
          if (
            (y !== other.ymin && y !== other.ymax) ||
            other.dx === 0 ||
            pillowRoundUp(intersection) !== pillowRoundUp(pillowIntersection(other, y))
          ) {
            continue;
          }
          const offset = y === current.ymax ? -1 : 1;
          const currentAdjacent = pillowIntersection(current, y + offset);
          if (y + offset >= other.ymin && y + offset <= other.ymax) {
            const otherAdjacent = pillowIntersection(other, y + offset);
            if (intersection > currentAdjacent + 1 && intersection > otherAdjacent + 1) {
              intersection = Math.fround(Math.max(currentAdjacent, otherAdjacent));
              intersection = Math.fround(pillowRoundUp(intersection) + 1);
              intersections[intersections.length - 1] = intersection;
            } else if (
              intersection < currentAdjacent - 1 &&
              intersection < otherAdjacent - 1
            ) {
              intersection = Math.fround(Math.min(currentAdjacent, otherAdjacent));
              intersection = Math.fround(pillowRoundUp(intersection) - 1);
              intersections[intersections.length - 1] = intersection;
            }
            break;
          }
        }
      }
    }
    intersections.sort((left, right) => left - right);
    for (let index = 1; index < intersections.length; index += 2) {
      fillMaskLine(
        mask,
        width,
        height,
        y,
        pillowRoundUp(intersections[index - 1]!),
        pillowRoundDown(intersections[index]!),
      );
    }
  }
}

export function setPixel(image: RgbaImage, x: number, y: number, color: Rgba): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  blendPixel(image.data, (y * image.width + x) * 4, color);
}

export function fillPolygon(
  image: RgbaImage,
  polygon: readonly Point[],
  color: Rgba,
): void {
  const xs = polygon.map((point) => point[0]);
  const ys = polygon.map((point) => point[1]);
  const left = Math.max(0, Math.floor(Math.min(...xs)));
  const right = Math.min(image.width - 1, Math.ceil(Math.max(...xs)));
  const top = Math.max(0, Math.floor(Math.min(...ys)));
  const bottom = Math.min(image.height - 1, Math.ceil(Math.max(...ys)));
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      if (pointInPolygon([x, y], polygon)) setPixel(image, x, y, color);
    }
  }
}

export function drawLine(
  image: RgbaImage,
  start: Point,
  end: Point,
  color: Rgba,
  width = 1,
): void {
  let x0 = Math.round(start[0]);
  let y0 = Math.round(start[1]);
  const x1 = Math.round(end[0]);
  const y1 = Math.round(end[1]);
  const dx = Math.abs(x1 - x0);
  const sx = x0 < x1 ? 1 : -1;
  const dy = -Math.abs(y1 - y0);
  const sy = y0 < y1 ? 1 : -1;
  let error = dx + dy;
  const low = -Math.floor((width - 1) / 2);
  const high = Math.ceil((width - 1) / 2);
  for (;;) {
    for (let offsetY = low; offsetY <= high; offsetY += 1) {
      for (let offsetX = low; offsetX <= high; offsetX += 1) {
        setPixel(image, x0 + offsetX, y0 + offsetY, color);
      }
    }
    if (x0 === x1 && y0 === y1) break;
    const doubled = 2 * error;
    if (doubled >= dy) {
      error += dy;
      x0 += sx;
    }
    if (doubled <= dx) {
      error += dx;
      y0 += sy;
    }
  }
}

export function strokePolygon(
  image: RgbaImage,
  polygon: readonly Point[],
  color: Rgba,
  width = 1,
): void {
  for (let index = 0; index < polygon.length; index += 1) {
    drawLine(image, polygon[index]!, polygon[(index + 1) % polygon.length]!, color, width);
  }
}

export function strokeRectangle(
  image: RgbaImage,
  left: number,
  top: number,
  right: number,
  bottom: number,
  color: Rgba,
  width = 1,
): void {
  strokePolygon(
    image,
    [
      [left, top],
      [right, top],
      [right, bottom],
      [left, bottom],
    ],
    color,
    width,
  );
}

export function fillEllipse(
  image: RgbaImage,
  centerX: number,
  centerY: number,
  radiusX: number,
  radiusY: number,
  color: Rgba,
): void {
  const left = Math.floor(centerX - radiusX);
  const right = Math.ceil(centerX + radiusX);
  const top = Math.floor(centerY - radiusY);
  const bottom = Math.ceil(centerY + radiusY);
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const normalized =
        ((x - centerX) * (x - centerX)) / (radiusX * radiusX) +
        ((y - centerY) * (y - centerY)) / (radiusY * radiusY);
      if (normalized <= 1) setPixel(image, x, y, color);
    }
  }
}
