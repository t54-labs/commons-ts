import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const activationScriptPath = ".github/scripts/activate-node-toolchain.sh";
const workflowPaths = [
  ".github/workflows/m7-compatibility.yml",
  ".github/workflows/m9-console.yml",
  ".github/workflows/m9-repository.yml",
  ".github/workflows/release.yml",
] as const;

function read(path: string): string {
  return readFileSync(resolve(repositoryRoot, path), "utf8");
}

function workflowJobs(workflow: string): string[] {
  const jobsStart = workflow.indexOf("\njobs:\n");
  if (jobsStart < 0) throw new Error("workflow jobs are missing");
  const body = workflow.slice(jobsStart + "\njobs:\n".length);
  const matches = [...body.matchAll(/^  [a-z][a-z0-9-]*:\n/gmu)];
  return matches.map((match, index) =>
    body.slice(match.index, matches[index + 1]?.index ?? body.length),
  );
}

describe("GitHub workflow toolchain contract", () => {
  it("installs a dedicated npm shim and asserts the exact declared versions", () => {
    const packageJson = JSON.parse(read("package.json")) as {packageManager?: unknown};
    const script = read(activationScriptPath);

    expect(packageJson.packageManager).toBe("npm@11.19.0");
    expect(script).toContain('readonly EXPECTED_NODE_VERSION="v24.14.0"');
    expect(script).toContain('readonly EXPECTED_NPM_VERSION="11.19.0"');
    expect(script).toContain('corepack enable npm --install-directory "$corepack_shim_directory"');
    expect(script).toContain('corepack install --global "npm@${EXPECTED_NPM_VERSION}"');
    expect(script).toContain('export PATH="${corepack_shim_directory}:${PATH}"');
    expect(script).toContain('printf \'%s\\n\' "$corepack_shim_directory" >> "$GITHUB_PATH"');
    expect(script).toContain('printf \'COREPACK_HOME=%s\\n\' "$COREPACK_HOME" >> "$GITHUB_ENV"');
    expect(script).toContain('if [[ "$actual_node_version" != "$EXPECTED_NODE_VERSION" ]]');
    expect(script).toContain('if [[ "$actual_npm_version" != "$EXPECTED_NPM_VERSION" ]]');
  });

  it.each(workflowPaths)("activates the pinned shim before npm commands in %s", (path) => {
    const workflow = read(path);
    const npmJobs = workflowJobs(workflow).filter((job) =>
      /(?:^|\n)\s+(?:run:\s*)?npm (?:ci|run|sbom|publish|view)\b/mu.test(job),
    );

    expect(npmJobs.length).toBeGreaterThan(0);
    for (const job of npmJobs) {
      const setupIndex = job.indexOf("actions/setup-node@");
      const activationIndex = job.indexOf(`source ${activationScriptPath}`);
      const npmIndex = job.search(
        /(?:^|\n)\s+(?:run:\s*)?npm (?:ci|run|sbom|publish|view)\b/mu,
      );
      expect(setupIndex).toBeGreaterThanOrEqual(0);
      expect(activationIndex).toBeGreaterThan(setupIndex);
      expect(npmIndex).toBeGreaterThan(activationIndex);
      expect(job).toContain("node-version: 24.14.0");
    }
    expect(workflow).not.toContain("corepack prepare");
  });
});
