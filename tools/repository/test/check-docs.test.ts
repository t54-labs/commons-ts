import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {afterEach, describe, expect, it} from "vitest";
import {markdownLinkTargets, scanDocumentation} from "../src/check-docs.ts";
import {sha256} from "../src/repository.ts";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-doc-check-test-"));
  temporaryDirectories.push(root);
  const initialized = spawnSync("git", ["init", "--quiet"], {cwd: root, encoding: "utf8"});
  if (initialized.status !== 0) throw new Error(initialized.stderr);
  return root;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("TypeScript documentation checks", () => {
  it("parses inline, image, angle-bracket, and reference links", () => {
    expect(
      markdownLinkTargets(
        "[one](docs/one.md) ![two](<assets/two.png>) [three][ref]\n\n[ref]: docs/three.md",
      ),
    ).toEqual(["docs/one.md", "assets/two.png", "docs/three.md"]);
  });

  it("uses CommonMark structure, includes HTML resources, and ignores code examples", () => {
    expect(
      markdownLinkTargets(
        [
          "[nested](docs/a_(b).md)",
          '<img src="assets/example.png" srcset="assets/example@2x.png 2x">',
          '<video poster="assets/poster.png"></video>',
          '<svg><use xlink:href="assets/icons.svg#check"></use></svg>',
          '<div style="background-image: url(assets/background.png)"></div>',
          "`[not a link](missing-inline.md)`",
          "```md",
          "[not a link](missing-fenced.md)",
          "```",
        ].join("\n"),
      ),
    ).toEqual([
      "docs/a_(b).md",
      "assets/example.png",
      "assets/example@2x.png",
      "assets/poster.png",
      "assets/icons.svg#check",
      "assets/background.png",
    ]);
  });

  it("accepts contained links, external URLs, anchors, and placeholder paths", () => {
    const root = temporaryRoot();
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "guide.md"), "# Guide\n", "utf8");
    writeFileSync(
      join(root, "README.md"),
      [
        "[guide](docs/guide.md)",
        "[section](#section)",
        "[external](https://example.com)",
        "Use `/Users/example`, `/home/user/project`, `/home/node`, or `/home/node/.commons`.",
      ].join("\n"),
      "utf8",
    );
    expect(scanDocumentation(root)).toEqual([]);
  });

  it("reports missing, escaping, and private-path references", () => {
    const root = temporaryRoot();
    const privatePath = ["/Users", "private-owner", "repo"].join("/");
    writeFileSync(
      join(root, "README.md"),
      ["[missing](docs/missing.md)", "[escape](../outside.md)", `Path: ${privatePath}`].join("\n"),
      "utf8",
    );
    expect(scanDocumentation(root)).toEqual([
      {path: "README.md", rule: "link-escape", target_sha256: sha256("../outside.md")},
      {path: "README.md", rule: "missing-link", target_sha256: sha256("docs/missing.md")},
      {path: "README.md", rule: "private-absolute-path"},
    ]);
  });

  it("does not scan Markdown ignored by Git", () => {
    const root = temporaryRoot();
    mkdirSync(join(root, "ignored"));
    writeFileSync(join(root, ".gitignore"), "ignored/\n", "utf8");
    writeFileSync(join(root, "README.md"), "# Public\n", "utf8");
    writeFileSync(join(root, "ignored", "draft.md"), "[missing](never-created.md)\n", "utf8");
    expect(scanDocumentation(root)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("rejects Markdown symlinks without reading them", () => {
    const root = temporaryRoot();
    const external = mkdtempSync(join(tmpdir(), "commons-doc-external-"));
    temporaryDirectories.push(external);
    writeFileSync(join(external, "secret.md"), "[secret](token-value)\n", "utf8");
    symlinkSync(join(external, "secret.md"), join(root, "README.md"));

    const result = scanDocumentation(root);
    expect(result).toEqual([{path: "README.md", rule: "unsafe-document-entry"}]);
    expect(JSON.stringify(result)).not.toContain("token-value");
  });

  it.skipIf(process.platform === "win32")("rejects local links that resolve outside the repository", () => {
    const root = temporaryRoot();
    const external = mkdtempSync(join(tmpdir(), "commons-doc-target-"));
    temporaryDirectories.push(external);
    writeFileSync(join(external, "guide.md"), "# External\n", "utf8");
    symlinkSync(join(external, "guide.md"), join(root, "guide.md"));
    writeFileSync(join(root, "README.md"), "[guide](guide.md)\n", "utf8");

    expect(scanDocumentation(root)).toEqual([
      {path: "guide.md", rule: "unsafe-document-entry"},
      {path: "README.md", rule: "link-escape", target_sha256: sha256("guide.md")},
    ]);
  });
});
