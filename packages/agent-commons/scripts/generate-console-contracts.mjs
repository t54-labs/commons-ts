import {readFile, writeFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";

import {consoleContractDocument} from "../dist/contracts/console-artifacts.js";

const outputUrl = new URL("../protocol/console.schema.json", import.meta.url);
const expected = `${JSON.stringify(consoleContractDocument(), null, 2)}\n`;

if (process.argv.includes("--check")) {
  let actual;
  try {
    actual = await readFile(outputUrl, "utf8");
  } catch (error) {
    console.error(`Console contract artifact is missing: ${fileURLToPath(outputUrl)}`);
    throw error;
  }
  if (actual !== expected) {
    console.error("Console contract artifact is stale. Run npm run generate:console:contracts --workspace agent-commons.");
    process.exitCode = 1;
  }
} else {
  await writeFile(outputUrl, expected, {encoding: "utf8", mode: 0o644});
  console.log(fileURLToPath(outputUrl));
}
