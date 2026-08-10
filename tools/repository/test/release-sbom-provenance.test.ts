import {describe, expect, it} from "vitest";
import {createReleaseSbom} from "../src/create-release-sbom.ts";
import {
  validateNpmProvenanceStatement,
  type NpmProvenanceExpectation,
} from "../src/verify-npm-provenance.ts";

const candidate = {
  package: "agent-commons@0.5.0",
  source: {
    commit: "c".repeat(40),
    lockfile_sha256: "d".repeat(64),
    tree: "e".repeat(40),
  },
  tarball: {name: "agent-commons-0.5.0.tgz", sha256: "a".repeat(64)},
};

function lockfile(): Record<string, unknown> {
  return {
    lockfileVersion: 3,
    packages: {
      "packages/agent-commons": {
        version: "0.5.0",
        dependencies: {fixture: "1.2.3", "@scope/scoped": "3.4.5"},
        optionalDependencies: {"optional-tool": "1.0.0"},
        peerDependencies: {"optional-peer": "^5.0.0", "peer-required": "^4.0.0"},
        peerDependenciesMeta: {"optional-peer": {optional: true}},
      },
      "node_modules/@scope/scoped": {
        version: "3.4.5",
        resolved: "https://registry.npmjs.org/@scope/scoped/-/scoped-3.4.5.tgz",
        integrity: `sha512-${Buffer.from("scoped").toString("base64")}`,
        license: "MIT",
      },
      "node_modules/fixture": {
        version: "1.2.3",
        resolved: "https://registry.npmjs.org/fixture/-/fixture-1.2.3.tgz",
        integrity: `sha512-${Buffer.from("fixture").toString("base64")}`,
        license: "MIT",
        dependencies: {transitive: "^2.0.0"},
      },
      "node_modules/peer-required": {
        version: "4.2.0",
        resolved: "https://registry.npmjs.org/peer-required/-/peer-required-4.2.0.tgz",
        integrity: `sha512-${Buffer.from("peer-required").toString("base64")}`,
        license: "ISC",
      },
      "node_modules/transitive": {
        version: "2.0.1",
        resolved: "https://registry.npmjs.org/transitive/-/transitive-2.0.1.tgz",
        integrity: `sha512-${Buffer.from("transitive").toString("base64")}`,
        license: "Apache-2.0",
      },
      "node_modules/unrelated-dev-tool": {version: "9.9.9", dev: true},
    },
  };
}

describe("exact release SBOM", () => {
  it("promotes the exact package and retains only its production closure", () => {
    const result = createReleaseSbom(
      lockfile(),
      {
        name: "agent-commons",
        version: "0.5.0",
        license: "Apache-2.0",
        dependencies: {"@scope/scoped": "3.4.5", fixture: "1.2.3"},
        optionalDependencies: {"optional-tool": "1.0.0"},
        peerDependencies: {"optional-peer": "^5.0.0", "peer-required": "^4.0.0"},
        peerDependenciesMeta: {"optional-peer": {optional: true}},
      },
      candidate,
    );

    expect(result["serialNumber"]).toMatch(/^urn:uuid:[0-9a-f-]+$/u);
    expect(result["metadata"]).toMatchObject({
      component: {
        "bom-ref": "pkg:npm/agent-commons@0.5.0",
        hashes: [{alg: "SHA-256", content: "a".repeat(64)}],
        name: "agent-commons",
        type: "application",
        version: "0.5.0",
      },
    });
    expect(result["components"]).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "@scope/scoped",
        purl: "pkg:npm/%40scope/scoped@3.4.5",
        version: "3.4.5",
      }),
      expect.objectContaining({name: "fixture", version: "1.2.3"}),
      expect.objectContaining({name: "peer-required", version: "4.2.0"}),
      expect.objectContaining({name: "transitive", version: "2.0.1"}),
    ]));
    expect(result["components"]).toHaveLength(4);
    expect(JSON.stringify(result)).not.toContain("optional-peer");
    expect(JSON.stringify(result)).not.toContain("optional-tool");
    expect(JSON.stringify(result)).not.toContain("commons-ts-workspace");
    expect(JSON.stringify(result)).not.toContain("unrelated-dev-tool");
    expect(JSON.stringify(result)).toContain("commons:source:commit");
  });

  it("rejects dependency drift between the exact package and lock graph", () => {
    expect(() =>
      createReleaseSbom(
        lockfile(),
        {
          name: "agent-commons",
          version: "0.5.0",
          dependencies: {"@scope/scoped": "3.4.5", fixture: "9.9.9"},
          optionalDependencies: {"optional-tool": "1.0.0"},
          peerDependencies: {"optional-peer": "^5.0.0", "peer-required": "^4.0.0"},
          peerDependenciesMeta: {"optional-peer": {optional: true}},
        },
        candidate,
      ),
    ).toThrow("dependencies differ from package-lock");
  });
});

const provenanceExpectation: NpmProvenanceExpectation = {
  commit: "c".repeat(40),
  packageName: "agent-commons",
  repository: "https://github.com/t54-labs/commons-ts",
  sha512: "f".repeat(128),
  tag: "v0.5.0",
  version: "0.5.0",
  workflowPath: ".github/workflows/release.yml",
};

function provenanceStatement(): Record<string, unknown> {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [
      {
        name: "pkg:npm/agent-commons@0.5.0",
        digest: {sha512: "f".repeat(128)},
      },
    ],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType:
          "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
        externalParameters: {
          workflow: {
            path: "/.github/workflows/release.yml",
            ref: "refs/tags/v0.5.0",
            repository: "https://github.com/t54-labs/commons-ts",
          },
        },
        resolvedDependencies: [
          {
            uri: "git+https://github.com/t54-labs/commons-ts@refs/tags/v0.5.0",
            digest: {gitCommit: "c".repeat(40)},
          },
        ],
      },
      runDetails: {builder: {id: "https://github.com/actions/runner/github-hosted"}},
    },
  };
}

describe("npm registry provenance policy", () => {
  it("binds package bytes to the signed workflow, tag, repository, and commit", () => {
    expect(() =>
      validateNpmProvenanceStatement(
        provenanceStatement(),
        provenanceExpectation,
      ),
    ).not.toThrow();
  });

  it("rejects a token-published or unrelated provenance statement", () => {
    const wrong = provenanceStatement();
    const predicate = wrong["predicate"] as Record<string, unknown>;
    const definition = predicate["buildDefinition"] as Record<string, unknown>;
    const external = definition["externalParameters"] as Record<string, unknown>;
    const workflow = external["workflow"] as Record<string, unknown>;
    workflow["ref"] = "refs/heads/main";
    expect(() =>
      validateNpmProvenanceStatement(wrong, provenanceExpectation),
    ).toThrow("workflow identity");
  });
});
