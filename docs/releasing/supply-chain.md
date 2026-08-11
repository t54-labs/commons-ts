# Release supply-chain controls

This document defines the release path for the independent TypeScript
implementation of Commons. It does not publish or retire the Python/PyPI
product, deploy `commons.t54.ai`, or change T54 production infrastructure.

No release operation is authorized merely because this workflow exists. Except
for the exact private alpha exceptions defined below, a release owner must
separately approve the npm namespace, public repository, stable tag, and GitHub
`npm-release` environment deployment. The alpha approvals cover npm
publication only; they do not authorize a Git tag or GitHub Release.

## Trust model

The ordinary stable release process follows four rules:

1. Build the npm tarball once from one clean, signed, annotated tag.
2. Bind the tarball to the exact Git commit, Git tree, and lockfile digest.
3. Move that same tarball through approval, attestation, npm publication, and
   GitHub Release without rebuilding it.
4. Fail closed when identity, signatures, checksums, registry bytes, or
   approval state cannot be verified.

The workflow serializes all stable versions through one release queue and
requires monotonically increasing npm `latest` versions. Re-running an older
already-published version may verify and repair its matching GitHub Release,
but it cannot move either npm or GitHub `latest` backward.

npm publication does not expose a compare-and-swap operation for `latest`.
The queue therefore closes only repository-internal races. Disallowing every
traditional publish token and keeping exactly one trusted publisher bound to
this queued workflow are mandatory release prerequisites, not optional
hardening. If either condition cannot be verified, do not approve the
`npm-release` Environment deployment.

The stable workflow is
[`.github/workflows/release.yml`](../../.github/workflows/release.yml). It is
tag-only and intentionally has no manual dispatch or branch trigger.

## Approved private-repository alpha publications

`agent-commons@0.5.0-alpha.1` was the first npm publication. It was built from
the private source repository, published with `--tag alpha` and
`--provenance=false`, and has no npm provenance. Its registry bytes and version
are immutable.

`agent-commons@0.5.0-alpha.2` was published under its own private-repository
exception and is now immutable historical evidence. Its registry bytes must
not be rebuilt, replaced, or reused for another publication.

`agent-commons@0.5.0-alpha.3` has a new, narrowly bounded approval under the
same private-repository constraint. It does not authorize a Git tag, GitHub
Release, container release, stable release, another version, another dist-tag,
or publication from rebuilt bytes. Keep `publishConfig.provenance` enabled;
only the exact alpha.3 publication command below overrides it.

The release maintainer must use Node `24.14.0` and npm `11.19.0`, run the
complete source gate, and retain one candidate from the final clean commit.
Immediately before publication, verify the authenticated npm user is the
approved owner and require all of the following official-registry state:

- exact version `agent-commons@0.5.0-alpha.3` returns `404`;
- the complete published-version set contains exactly `0.5.0-alpha.1` and
  `0.5.0-alpha.2`; and
- the complete dist-tag map contains exactly `alpha: 0.5.0-alpha.2` and
  `latest: 0.5.0-alpha.1`.

Verify `SHA256SUMS` plus `RELEASE-CANDIDATE.json`, then publish that exact
retained tarball rather than the workspace:

```bash
npm publish <exact-tarball> \
  --registry https://registry.npmjs.org/ \
  --access public \
  --tag alpha \
  --provenance=false
```

After publication, download the registry tarball from the official registry
and require it to be byte-identical to the retained alpha.3 candidate. Require
the complete published-version set to contain exactly `0.5.0-alpha.1`,
`0.5.0-alpha.2`, and `0.5.0-alpha.3`. Require the complete dist-tag map to
contain exactly `alpha: 0.5.0-alpha.3` and `latest: 0.5.0-alpha.1`, then install
alpha.3 from the registry in a fresh temporary prefix and run the CLI version
and help checks. Record explicitly that this immutable version has no npm
provenance.

Do not store or print the npm credential, publish a placeholder, add, remove,
or move `latest`, or reuse `0.5.0-alpha.3` after a failed or uncertain
publication. `--tag alpha` changes only `alpha`; `latest` must remain on
alpha.1. Alpha.1 and alpha.2 remain immutable historical versions. While the
repository remains private, the provenance-enforcing stable workflow is not a
usable publication path. Any later npm version requires a separately reviewed
private-repository release policy or a return to the public,
provenance-enforcing stable path below.

## One-time repository configuration

Before the first stable release, a repository administrator must complete all
of the following:

1. Make the intended source repository public and confirm that the package
   metadata names that exact repository.
2. Ensure the approved release account controls the unscoped `agent-commons`
   npm package name. Unscoped packages are account-owned, not organization
   namespaces; its separately reviewed first-publication bootstrap is defined
   above and is not part of the stable workflow.
3. In npm package settings, add a GitHub Actions trusted publisher bound to:
   - organization or user: `t54-labs`;
   - repository: `commons-ts`;
   - workflow: `release.yml`;
   - environment: `npm-release`;
   - allowed action: **npm publish only**.
4. In npm **Publishing access**, select **Require two-factor authentication and
   disallow tokens**, revoke every legacy automation or granular publish token,
   and verify that the workflow above is the package's only trusted publisher.
5. Create the GitHub Environment `npm-release` and configure:
   - at least one required reviewer who is not the tag author;
   - no self-approval;
   - no administrator bypass, when the repository plan exposes that control;
   - deployment branches and tags restricted to protected stable release tags;
   - Environment variable `NPM_PUBLISHING_BOUNDARY` set to
     `trusted-publisher-only` only after the npm controls in step 4 are
     independently verified;
   - no npm token, registry password, or other publishing secret.
6. Protect stable tags and require signed tags from approved release owners.
7. Keep GitHub artifact attestations enabled for the public repository.

The workflow requires npm trusted publishing and GitHub OIDC. Do not add
`NPM_TOKEN`, `NODE_AUTH_TOKEN`, an npm automation token, or an `.npmrc` auth
entry to repository, organization, or Environment secrets.

## Prepare a release

The release commit must satisfy every item below before a tag is created:

1. The package version is stable `MAJOR.MINOR.PATCH`; prerelease identifiers
   are not accepted by the stable workflow.
2. `CHANGELOG.md`, README, onboarding docs, the packaged README, and packaged
   Skills name the same exact version.
3. `package-lock.json` is committed and the worktree is clean.
4. Local type, test, documentation, public-tree/history, package, container,
   compatibility, recovery, and clean-room adopter gates pass against the
   release commit.
5. The release owner reviews the sanitized evidence bundle and known
   limitations.

Create an annotated, signed tag whose target is the release commit:

```bash
git tag --sign --annotate v0.5.0 --message "Release v0.5.0"
git show --show-signature v0.5.0
git push origin v0.5.0
```

Pushing the tag starts verification. It does not bypass the protected
`npm-release` Environment: the publish job waits for the configured reviewer.

## What the workflow proves

The `verify` job:

- rejects anything except `vMAJOR.MINOR.PATCH`;
- requires an annotated tag that resolves to the workflow commit;
- asks the GitHub Git Tags API to confirm the signature is verified;
- activates the repository-declared Node and npm versions;
- installs only the committed lockfile with `npm ci`;
- runs the portable workspace type, product, documentation, public-tree,
  history, and frozen-oracle parity gates before building a candidate;
- produces two byte-identical npm packs and retains one exact tarball;
- validates package contents, legal files, entrypoints, public provenance, and
  source identity;
- promotes the exact tarball's `agent-commons` component and its reachable
  production dependency graph into a deterministic CycloneDX 1.5 SBOM; it
  rejects the private monorepo root as an SBOM subject;
- records the signed annotated tag-object SHA in `RELEASE-CANDIDATE.json`;
- emits `SHA256SUMS` and `ARTIFACTS.sha256`; and
- uploads one commit-addressed workflow artifact.

After Environment approval, the `publish` job:

- downloads that same artifact instead of rebuilding;
- verifies every artifact checksum plus commit, tree, lockfile, package,
  version, tag object, filename, size, and tarball digest;
- creates GitHub build-provenance and SBOM attestations for the exact tarball;
- compares the target with npm's complete published-version index as well as
  `latest`, refuses inconsistent or out-of-order state, and publishes the exact
  tarball through npm trusted publishing and OIDC; and
- holds no GitHub contents-write permission.

The read-only `registry-verify` job then:

- rechecks the remote tag object and signature after the approval delay;
- pins publication and metadata reads to the official npm registry, downloads
  the registry tarball from that approved origin, and requires it to be
  byte-identical to the candidate;
- cryptographically verifies npm's Sigstore provenance and requires the exact
  public repository, workflow, tag ref, Git commit, package PURL, and tarball
  SHA-512;
- separately verifies the GitHub SLSA provenance and CycloneDX predicates,
  signer workflow, source ref, source digest, and hosted-runner identity; and
- verifies that npm `latest` still matches the monotonic publication decision.

Only after those checks does the `release` job receive GitHub contents-write
permission. It rechecks the tag again, requires the exact target commit and
complete five-file asset set by name, byte size, and SHA-256 digest, rejects
unexpected old assets, and creates or repairs the matching GitHub Release
without changing `latest` for an older rerun. The signed annotated tag and its
peeled commit are authoritative; GitHub Release `target_commitish` is not used
because GitHub ignores that field when the tag already exists.

`publishConfig.provenance` remains enabled. npm publication must fail rather
than silently fall back to an unprovenanced token-based upload.

## Independent verification

After a successful release, verify it from a clean machine:

```bash
npm view agent-commons@0.5.0 version dist.tarball --json
gh release download v0.5.0 \
  --repo t54-labs/commons-ts \
  --pattern 'agent-commons-0.5.0.tgz' \
  --pattern 'SHA256SUMS'
sha256sum --check SHA256SUMS
gh attestation verify agent-commons-0.5.0.tgz \
  --repo t54-labs/commons-ts
```

Install and run the exact public package only after its digest matches the
accepted clean-room evidence bundle.

## Failure and retry policy

- **Verification failure:** fix the source on a new commit. Never move or
  overwrite the failed tag. Create a new version and a new signed tag.
- **Approval denied:** leave the package unpublished. The candidate artifact
  expires automatically and has no release authority on its own.
- **Attestation or OIDC failure:** do not introduce a token fallback. Correct
  trusted-publisher, Environment, repository-visibility, or permission
  configuration and rerun the unchanged tag only when the source and artifact
  remain valid.
- **npm version already exists:** npm versions are immutable. The workflow
  accepts the version only when the registry tarball is byte-identical to the
  approved candidate and npm exposes valid OIDC provenance for the exact
  repository, workflow, tag, and commit; otherwise it fails and requires a new
  version.
- **GitHub Release failure after verified npm publication:** rerun the publish
  job. It verifies the existing npm bytes and idempotently uploads the matching
  release assets.
- **Suspected compromise:** stop releases, remove the npm trusted-publisher
  binding, disable the `npm-release` Environment, preserve audit evidence, and
  follow the repository's published security policy. Do not delete or rewrite
  published evidence.
- **Token access or a second publisher detected:** reject the Environment
  approval. Restore disallow-tokens policy and the single trusted-publisher
  boundary before retrying; repository concurrency cannot serialize an
  external publisher.

## Rollback

npm package versions cannot be replaced. Operational rollback means selecting
the previous accepted TypeScript version, restoring the adopter's verified
backup when state rollback is required, refreshing Skills/runtime adapters,
and restarting sessions. Publish a corrected version rather than reusing or
moving a tag.

This rollback model applies only to teams that selected the TypeScript product.
T54's Python production service and PyPI release line remain independent.

## Authoritative references

- [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
- [npm provenance statements](https://docs.npmjs.com/generating-provenance-statements/)
- [npm SBOM generation](https://docs.npmjs.com/generating-sboms/)
- [GitHub artifact attestations](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds)
- [GitHub deployment environments](https://docs.github.com/en/actions/deployment/targeting-different-environments/managing-environments-for-deployment)
- [GitHub concurrency queues](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
- [GitHub Releases API](https://docs.github.com/en/rest/releases/releases)
- [GitHub signed tags](https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-tags)
