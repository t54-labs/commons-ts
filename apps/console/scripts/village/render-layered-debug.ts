import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {drawText} from "./debug-drawing.ts";
import {pointInPolygon, type LayeredLevel, type Point} from "./geometry.ts";
import {
  compositeImage,
  createRgbaImage,
  drawLine,
  fillEllipse,
  fillPolygon,
  loadRgba,
  savePng,
  strokePolygon,
  strokeRectangle,
  type RgbaImage,
} from "./image.ts";

const consoleRoot = fileURLToPath(new URL("../../", import.meta.url));

export interface LayeredDebugOptions {
  levelPath?: string;
  publicDirectory?: string;
  outputPath?: string;
}

export async function renderLayeredDebug(
  options: LayeredDebugOptions = {},
): Promise<RgbaImage> {
  const levelPath =
    options.levelPath ?? join(consoleRoot, "assets-source", "village", "level-v3.json");
  const publicDirectory = options.publicDirectory ?? join(consoleRoot, "public");
  const outputPath =
    options.outputPath ?? join(consoleRoot, "test-results", "village-layered-debug.png");
  const level = JSON.parse(await readFile(levelPath, "utf8")) as LayeredLevel;
  const base = await loadRgba(join(publicDirectory, level.map.asset));
  const overlay = createRgbaImage(base.width, base.height);

  for (const polygon of level.navigation.walkable_polygons) {
    fillPolygon(overlay, polygon, [56, 221, 151, 42]);
    strokePolygon(overlay, polygon, [56, 221, 151, 210], 2);
  }

  const collisionPolygons: (readonly Point[])[] = [];
  for (const item of level.objects) {
    const sprite = await loadRgba(join(publicDirectory, item.asset));
    const [x, y] = item.position;
    const left = Math.round(x - sprite.width / 2);
    const top = y - sprite.height;
    strokeRectangle(overlay, left, top, left + sprite.width, y, [255, 214, 92, 235], 2);
    fillEllipse(overlay, x, item.depth_y, 4, 4, [255, 214, 92, 255]);
    drawText(overlay, item.id, left + 3, top + 3, [255, 255, 255, 255], {
      stroke: [18, 43, 43, 255],
    });
    for (const polygon of item.collision_polygons) {
      collisionPolygons.push(polygon);
      fillPolygon(overlay, polygon, [255, 80, 80, 70]);
      strokePolygon(overlay, polygon, [255, 80, 80, 235], 2);
    }
  }

  for (const boundary of level.boundaries) {
    for (const polygon of boundary.collision_polygons) {
      collisionPolygons.push(polygon);
      fillPolygon(overlay, polygon, [255, 63, 92, 92]);
      strokePolygon(overlay, polygon, [255, 63, 92, 255], 3);
    }
  }

  for (const portal of level.portals) {
    drawLine(overlay, portal.inside, portal.outside, [83, 255, 211, 255], 5);
    fillEllipse(overlay, portal.inside[0], portal.inside[1], 6, 6, [83, 255, 211, 255]);
    fillEllipse(overlay, portal.outside[0], portal.outside[1], 6, 6, [83, 255, 211, 255]);
  }

  const blockedSlots: {station: string; slot: Point}[] = [];
  for (const station of level.stations) {
    for (const slot of station.agent_slots) {
      const clearanceSamples: readonly Point[] = [
        slot,
        [slot[0] - 8, slot[1]],
        [slot[0] + 8, slot[1]],
        [slot[0], slot[1] - 3.6],
        [slot[0], slot[1] + 3.6],
      ];
      const blocked = collisionPolygons.some((polygon) =>
        clearanceSamples.some((sample) => pointInPolygon(sample, polygon)),
      );
      fillEllipse(
        overlay,
        slot[0],
        slot[1],
        5,
        5,
        blocked ? [255, 80, 80, 255] : [105, 202, 255, 255],
      );
      if (blocked) blockedSlots.push({station: station.id, slot});
    }
  }
  if (blockedSlots.length > 0) {
    throw new Error(`Agent slots intersect collisions: ${JSON.stringify(blockedSlots)}`);
  }

  compositeImage(base, overlay, 0, 0);
  await savePng(base, outputPath);
  return base;
}
