#!/usr/bin/env node
import {buildLayeredAssets} from "./village/build-layered-assets.ts";
import {buildObjectAtlas} from "./village/build-object-atlas.ts";
import {buildWalkSheets} from "./village/build-walk-sheets.ts";

await buildLayeredAssets();
await buildObjectAtlas();
await buildWalkSheets();
process.stdout.write("Built deterministic Commons village assets.\n");
