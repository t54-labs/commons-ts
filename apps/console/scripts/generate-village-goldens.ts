#!/usr/bin/env node
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {resizeNearest, savePng} from "./village/image.ts";
import {renderLayeredDebug} from "./village/render-layered-debug.ts";
import {renderLevelDebug} from "./village/render-level-debug.ts";

const consoleRoot = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(consoleRoot, "assets-golden", "village");
const layered = await renderLayeredDebug();
const level = await renderLevelDebug();
await savePng(
  resizeNearest(layered, 836, 471),
  join(outputDirectory, "village-layered-debug.png"),
);
await savePng(
  resizeNearest(level, 836, 471),
  join(outputDirectory, "village-level-debug.png"),
);
process.stdout.write("Updated the two reviewable village debug goldens.\n");
