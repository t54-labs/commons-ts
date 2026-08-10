import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

describe("Relay container candidate documentation", () => {
  it("consumes the retained release candidate instead of packing a clean checkout", () => {
    const documentation = readFileSync(
      resolve(repositoryRoot, "docs/deployment/relay-container.md"),
      "utf8",
    );

    expect(documentation).toContain("npm run check:release:candidate");
    expect(documentation).toContain("SHA256SUMS");
    expect(documentation).toContain("agent-commons-0.5.0-alpha.0.tgz");
    expect(documentation).toContain("$CONTAINER_CONTEXT/agent-commons.tgz");
    expect(documentation).not.toMatch(/^npm pack\b/mu);
  });
});
