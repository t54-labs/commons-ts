# Release process

This process applies to the standalone Commons TypeScript npm package and
self-hosted container artifacts. T54's production service remains on its
Python implementation and is not an operation of this release process.

Publishing a package, pushing a release tag, creating a GitHub Release,
changing repository visibility, or deploying an externally reachable service
requires explicit release-owner authorization. Local checks never imply that
authorization.

## Version policy

Commons TypeScript follows Semantic Versioning:

- patch releases contain compatible fixes;
- minor releases add compatible behavior; and
- major releases may change documented public contracts.

Before `1.0.0`, minor versions may include contract changes, but every change
must still be documented and supported by compatibility and adoption evidence.
Use prerelease identifiers in this order as confidence increases:

- `alpha.N` for incomplete surfaces and rapid iteration;
- `beta.N` for feature-complete adopter testing; and
- `rc.N` for a frozen release shape with only release-blocking fixes allowed.

For ordinary releases, the package version, signed tag, Changelog entry,
documentation pins, tarball, container labels, checksums, SBOM, and provenance
must identify the same release. The completed private alpha.1 and alpha.2
publications, and the separately approved private alpha.3 publication, have no
release tag, container release, GitHub Release, or provenance. Their Changelog
entries, package versions, retained tarballs, checksums, and SBOMs must each
identify their exact immutable version.

## Roles

The maintainers assign one release maintainer for each version. The release
maintainer freezes scope, verifies approvals and evidence, retains the exact
candidate, coordinates publication, and records final digests. A different
maintainer reviews release metadata and high-impact exceptions.

## Prepare the source

1. Start from a clean, committed default branch with required reviews merged.
2. Set the intended version in package metadata and lockfile.
3. Move relevant entries from `Unreleased` into a dated version section in
   `CHANGELOG.md`, leaving a new empty `Unreleased` section.
4. Verify onboarding, support, security, operator, and upgrade documentation.
5. Run the complete applicable source gates from
   [Testing](testing.md), recording skips and platform limits.
6. Confirm public-tree and history scans contain no secrets or private
   material.

## Build one exact candidate

Create the retained candidate from the clean release commit:

```bash
npm run check:release:candidate \
  --workspace @agent-commons/repository-tools -- \
  --output-dir ../commons-release-candidate --json
```

Verify `SHA256SUMS` and `RELEASE-CANDIDATE.json`. All package-install,
performance, container, self-hosting, upgrade, rollback, and clean-room tests
must consume this tarball. Rebuilding with `npm pack` creates a different
candidate and invalidates downstream evidence.

Build Relay and Console images from the verified candidate context. Record
image digests, non-root user, `/data` persistence behavior, health and
readiness, graceful stop, backup and restore, SBOMs, and provenance. An image
tag without a digest is not release evidence.

## Acceptance gates

Before a stable or release-candidate publication, verify:

- exact tarball install and upgrade on supported macOS and Linux targets;
- declared architecture coverage;
- fresh self-hosted Relay and Console setup with new secrets and state;
- real Codex, Claude Code, and Cline collaboration where declared;
- message, task, stream, audit, lease fencing, backup, restore, and rollback;
- frozen-oracle interoperability within the documented compatibility window;
- checksums, package contents, container contents, SBOMs, and provenance; and
- no unexplained skips, stale reports, dirty source, or rebuilt substitutes.

General availability additionally requires an independent clean-room adopter
to complete the documented workflow without private T54 infrastructure.

## Signed tag policy

Release tags are cryptographically signed, annotated tags named
`v<version>`. The tag must point to the reviewed release commit and pass the
tag-aware release checker. Unsigned or lightweight tags are not release tags.

Create the tag only after explicit authorization, using the maintainer's
configured GPG or SSH signing identity, then verify the signature locally and
through the hosting provider before publication. Do not move or replace a
published release tag. A correction receives a new version.

## Publication

The `agent-commons@0.5.0-alpha.1` and `agent-commons@0.5.0-alpha.2`
publications are complete and immutable. The exact retained
`agent-commons@0.5.0-alpha.3` tarball is separately authorized for local
publication from the private repository with `--tag alpha` and
`--provenance=false`, as defined in the supply-chain controls. npm `latest`
must remain `0.5.0-alpha.1`; only the `alpha` dist-tag may move from alpha.2 to
alpha.3. This authorization does not cover any later version, another dist-tag,
a Git tag, GitHub Release, or container release.

Every ordinary npm release must use Trusted Publishing from the approved public
repository workflow with short-lived OIDC credentials and npm provenance. Do
not use a maintainer's long-lived npm token for an ordinary release. The
workflow and registry attestation must bind the package digest, repository,
tag, workflow path, and source commit.

Publish only the already verified tarball and declared container digests.
Create release notes from the Changelog, attach checksums and SBOMs, and record
links to provenance and acceptance evidence. Publication is incomplete until a
fresh environment verifies registry download, checksum, signature or
attestation, CLI startup, and container health.

## Rollback and failed releases

If a candidate fails before publication, discard it, fix the source, assign a
new prerelease version when its bytes may have escaped, and repeat every
downstream exact-artifact gate.

If a published release is unsafe, stop recommending it, publish an advisory
when appropriate, restore the last verified TypeScript release and backup in
affected self-hosted environments, and prepare a new version. Never overwrite
registry bytes or move the signed tag. Document the failure, affected versions,
containment, and new evidence in the Changelog and release notes.

## Release record

Retain, without secrets:

- approvals and signed tag verification when a release tag exists;
- source commit, tree, and lockfile digest;
- npm tarball name, size, and SHA-256;
- image digests and SBOM digests;
- provenance verification when generated, or the recorded approved absence of
  provenance for the exact private alpha.1, alpha.2, and alpha.3 exceptions, plus
  registry verification;
- exact commands, platforms, results, and skips;
- clean-room adopter evidence; and
- rollback exercise results.
