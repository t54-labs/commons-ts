# Release artifact verification

## Purpose

The repository validates the bytes that would be published, not only the
source directory that produced them. The bounded M9 gate is:

```bash
npm run check:release
```

It performs these steps without publishing, tagging, deploying, or contacting
the npm registry:

1. validate the `agent-commons` source package identity, exact dependency
   versions, two bins, package file allowlist, engines, repository metadata,
   public provenance configuration, and byte-identical legal files;
2. copy the exact worktree into two independent clean build roots that share
   only the already locked dependency tree;
3. build each root under a separate minimal allowlisted environment, then pack
   one npm tarball from each build;
4. inspect both archives directly, including paths, entry types, modes,
   package identity, required assets, private state, credential patterns,
   Python content, and source/package asset hashes; and
5. require identical SHA-256 digests from both archives.

Prerelease and stable candidates use the same production-byte policy. Source
maps, TypeScript build metadata, and internal testing runners are excluded from
every retained candidate. Supplying `--tag` adds stable-release identity
policy: the annotated tag must resolve to a clean `HEAD` at the stable package
version, and the Changelog and onboarding pins must exist. It does not change
the package byte allowlist that M12 tested.

To retain the exact checked artifact for a later release-candidate stage:

```bash
npm run check:release:candidate \
  --workspace @agent-commons/repository-tools -- \
  --output-dir ../commons-release-candidate --json
```

The source worktree must be clean and committed. The output directory receives
the tarball, `SHA256SUMS`, and `RELEASE-CANDIDATE.json`. The identity manifest
binds the tarball name, byte size, and SHA-256 to the package identity, source
commit, source tree, and `package-lock.json` SHA-256. Performance, container,
clean-room, and later publish stages must consume that retained tarball and
verify both manifests; they must never rebuild it.

The complete cross-platform acceptance procedure is documented in
[M12 independent adoption acceptance](m12-independent-adoption.md).

## Provenance boundary

`check-release.ts` validates a decoded in-toto SLSA v1 statement against the
exact tarball SHA-256, npm package identity, GitHub builder, repository, and
the exact release workflow path, tag ref, and source commit. The accepted
builder and build type match npm 11.19.0's GitHub-hosted provenance generator;
substring matches are rejected. This is policy validation after cryptographic
verification; it does not verify a Sigstore signature itself.

The release workflow must use npm trusted publishing on a GitHub-hosted runner
with `id-token: write`, then verify registry signatures and attestations with
the current npm CLI. npm currently generates provenance only for public
packages built from public repositories, so the private rewrite repository
cannot produce the final registry provenance until the separately authorized
public release step. See the official npm documentation for
[provenance](https://docs.npmjs.com/generating-provenance-statements/) and
[trusted publishing](https://docs.npmjs.com/trusted-publishers/).

The published `agent-commons@0.5.0-alpha.1` and
`agent-commons@0.5.0-alpha.2`, plus the separately approved
`agent-commons@0.5.0-alpha.3`, are private-repository exceptions with no npm
provenance. For each version, source-to-registry binding is the retained
candidate manifest, checksums, and required byte-for-byte registry download
comparison. The command-line override applies only to those exact versions;
`publishConfig.provenance` remains enabled as the ordinary-release guard.

## Extracted image interface

The same checker accepts `--image-root` and `--image-policy` together. The
policy is a small JSON contract:

```json
{
  "schemaVersion": 1,
  "requiredFiles": ["app/package.json", "app/commonsd"],
  "executableFiles": ["app/commonsd"]
}
```

The checker rejects missing files, symlinks, unsupported entries, unsafe modes,
private state paths, oversized files, and credential patterns. M11 owns the
actual non-root Relay and Console images and will invoke this interface against
their extracted filesystems.

## Proof boundary

This gate proves source policy, deterministic npm packaging, archive structure,
asset identity, and local provenance/image policy parsing. It does not prove a
registry signature, reserve the npm name, publish a package, build the final
container images, or authorize a public release. Those actions remain
separately gated in M11 and M12.
