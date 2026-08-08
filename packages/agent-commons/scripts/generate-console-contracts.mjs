import {readFile, writeFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";

import {
  consoleContractDocument,
  consoleOpenApiDocument,
} from "../dist/contracts/console-artifacts.js";

const artifacts = [
  {
    name: "Console JSON Schema",
    outputUrl: new URL("../protocol/console.schema.json", import.meta.url),
    expected: `${JSON.stringify(consoleContractDocument(), null, 2)}\n`,
  },
  {
    name: "Console OpenAPI",
    outputUrl: new URL("../protocol/console.openapi.json", import.meta.url),
    expected: `${JSON.stringify(consoleOpenApiDocument(), null, 2)}\n`,
  },
];

if (process.argv.includes("--check")) {
  for (const artifact of artifacts) {
    let actual;
    try {
      actual = await readFile(artifact.outputUrl, "utf8");
    } catch (error) {
      console.error(`${artifact.name} artifact is missing: ${fileURLToPath(artifact.outputUrl)}`);
      throw error;
    }
    if (actual !== artifact.expected) {
      console.error(`${artifact.name} artifact is stale. Run npm run generate:console:contracts --workspace agent-commons.`);
      process.exitCode = 1;
    }
  }
} else {
  for (const artifact of artifacts) {
    await writeFile(artifact.outputUrl, artifact.expected, {encoding: "utf8", mode: 0o644});
    console.log(fileURLToPath(artifact.outputUrl));
  }
}
