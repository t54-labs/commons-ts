#!/usr/bin/env node
import {renderLayeredDebug} from "./village/render-layered-debug.ts";
import {renderLevelDebug} from "./village/render-level-debug.ts";

const layered = await renderLayeredDebug();
const level = await renderLevelDebug();
process.stdout.write(
  `Rendered deterministic village debug images ` +
    `(${String(layered.width)}x${String(layered.height)}, ` +
    `${String(level.width)}x${String(level.height)}).\n`,
);
