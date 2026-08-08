import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {drawText} from "./debug-drawing.ts";
import {type AtlasLevel, type Point} from "./geometry.ts";
import {
  compositeImage,
  createRgbaImage,
  drawLine,
  fillPolygon,
  loadRgba,
  savePng,
  strokePolygon,
  type RgbaImage,
} from "./image.ts";

const consoleRoot = fileURLToPath(new URL("../../", import.meta.url));

export interface LevelDebugOptions {
  levelPath?: string;
  mapPath?: string;
  outputPath?: string;
}

function translatePolygon(polygon: readonly Point[], x: number, y: number): Point[] {
  return polygon.map((point) => [point[0] + x, point[1] + y]);
}

export async function renderLevelDebug(options: LevelDebugOptions = {}): Promise<RgbaImage> {
  const levelPath =
    options.levelPath ?? join(consoleRoot, "assets-source", "village", "level.json");
  const mapPath =
    options.mapPath ?? join(consoleRoot, "public", "village", "commons-village-map-v2.png");
  const outputPath =
    options.outputPath ?? join(consoleRoot, "test-results", "village-level-debug.png");
  const level = JSON.parse(await readFile(levelPath, "utf8")) as AtlasLevel;
  const base = await loadRgba(mapPath);
  const overlay = createRgbaImage(base.width, base.height);

  for (const polygon of level.navigation.walkable_polygons) {
    fillPolygon(overlay, polygon, [45, 220, 155, 34]);
    strokePolygon(overlay, polygon, [75, 255, 185, 190], 2);
  }
  for (const objectConfig of level.objects) {
    const [cropX, cropY] = objectConfig.crop;
    const maskColor =
      (objectConfig.render_layer ?? "world") === "world"
        ? ([255, 217, 86, 220] as const)
        : ([80, 180, 255, 220] as const);
    for (const polygon of objectConfig.mask_polygons) {
      strokePolygon(overlay, translatePolygon(polygon, cropX, cropY), maskColor, 2);
    }
    for (const polygon of objectConfig.collision_polygons) {
      fillPolygon(overlay, polygon, [255, 70, 70, 70]);
      strokePolygon(overlay, polygon, [255, 70, 70, 240], 2);
    }
    const depthX = cropX + 8;
    drawLine(
      overlay,
      [depthX, objectConfig.depth_y],
      [depthX + 34, objectConfig.depth_y],
      [255, 255, 255, 230],
      2,
    );
    drawText(
      overlay,
      objectConfig.id,
      depthX + 38,
      objectConfig.depth_y - 6,
      [255, 255, 255, 245],
      {stroke: [0, 0, 0, 220]},
    );
  }

  compositeImage(base, overlay, 0, 0);
  await savePng(base, outputPath);
  return base;
}
