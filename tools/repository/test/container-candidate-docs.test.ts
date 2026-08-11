import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

describe("self-hosting documentation", () => {
  it("binds exact-package recovery to a retained release candidate when supplied", () => {
    const runner = readFileSync(
      resolve(
        repositoryRoot,
        "packages/agent-commons/src/testing/runtime-recovery-package-runner.ts",
      ),
      "utf8",
    );
    const installation = readFileSync(
      resolve(
        repositoryRoot,
        "packages/agent-commons/src/testing/runtime-recovery-package-installation.ts",
      ),
      "utf8",
    );

    expect(runner).toContain('process.env["COMMONS_RELEASE_CANDIDATE_TARBALL"]');
    expect(runner).toContain("verifyReleaseCandidate(resolve(retainedReleaseCandidate))");
    expect(runner).toContain("assertReleaseCandidateMatchesRepository(");
    expect(runner).toContain("retained_release_candidate: retainedReleaseCandidate !== undefined");
    expect(runner).toContain(
      "installAdopterIntegrations(installationContext, cliEntrypoint, recoveryEnvironment)",
    );
    expect(runner).toContain(
      "verifyOfflineDoctor(installationContext, cliEntrypoint, recoveryEnvironment)",
    );
    expect(runner).toContain(
      "uninstallAdopterIntegrations(installationContext, cliEntrypoint, recoveryEnvironment)",
    );
    expect(runner).toContain("uninstallPackageAndVerifyBins(installationContext)");
    expect(installation).toContain('"uninstall",');
    expect(installation).toContain('const bins = ["commons", "commonsd"]');
    expect(installation).toContain('bins_removed: [...bins]');
    expect(installation).toContain("doctor: {ok: true, connectivity_attempted: false}");
  });

  it("uses the retained candidate and prepared Console bytes", () => {
    const documentation = readFileSync(
      resolve(repositoryRoot, "docs/deployment/self-hosting.md"),
      "utf8",
    );

    expect(documentation).toContain("npm run check:release:candidate");
    expect(documentation).toContain("SHA256SUMS");
    expect(documentation).toContain("RELEASE-CANDIDATE.json");
    expect(documentation).toContain("prepare-context.mjs");
    expect(documentation).toContain("artifact-manifest.json");
    expect(documentation).not.toMatch(/^npm pack\b/mu);
  });

  it("documents private tokens, TLS, durability, graceful stop, and generation restore", () => {
    const documentation = readFileSync(
      resolve(repositoryRoot, "docs/deployment/self-hosting.md"),
      "utf8",
    );

    for (const required of [
      "COMMONS_RELAY_TOKEN_FILE",
      "COMMONS_CONSOLE_TOKEN_FILE",
      "127.0.0.1:8080",
      "proxy_buffering off",
      "/data/relay/relay.db",
      "/data/backups/relay.db.generations",
      "--profile tools run --rm backup",
      "--profile tools run --rm restore",
      "stop --timeout 30 console relay",
      "/home/node/.commons",
      "--user 1000:1000",
    ]) {
      expect(documentation).toContain(required);
    }
    expect(documentation).toContain("Never delete a live `-wal` or `-shm`");
    expect(documentation).toContain("does not push images");
  });
});
