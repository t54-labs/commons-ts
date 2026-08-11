# M12 independent adoption acceptance

## Purpose

M12 proves that a TypeScript-native team can install, self-host, operate,
recover, and upgrade Commons from retained release artifacts. It does not
exercise T54 production, migrate `commons.t54.ai`, publish npm, create a public
Release, or retire the Python/PyPI product.

The acceptance decision is artifact-bound. Source-checkout tests may find
defects, but they cannot satisfy M12 by themselves.

## One-candidate rule

Generate one candidate from a clean committed tree:

```bash
npm run check:release:candidate \
  --workspace @agent-commons/repository-tools -- \
  --output-dir /absolute/outside-repository/candidate --json

npm run create:release:sbom \
  --workspace @agent-commons/repository-tools -- \
  --candidate /absolute/outside-repository/candidate/RELEASE-CANDIDATE.json \
  --tarball /absolute/outside-repository/candidate/agent-commons-0.5.0-alpha.3.tgz \
  --lockfile /absolute/source/package-lock.json \
  --output /absolute/outside-repository/candidate/agent-commons-0.5.0-alpha.3.cdx.json
```

Every current-version report must name the same package identity and tarball
SHA-256 from `RELEASE-CANDIDATE.json`. The candidate is invalidated when the
source commit or source tree changes. A test may use source-owned harness code,
but the product under test must be the retained tarball or the image/context
assembled from that tarball.

## Acceptance matrix

| Roadmap item | Required evidence | Product boundary |
| --- | --- | --- |
| M12.1 | Fresh homes, neutral workspaces, sanitized identities, no T54 state | No source checkout dependency in the adopter environment |
| M12.2 | macOS plus Linux `arm64` and `amd64` install, bins, Skills, adapters, Doctor, collaboration, and uninstall reports | Same tarball digest on every platform |
| M12.3 | Standalone non-root Relay/Console kit, TLS proxy, Secure Console session, SSE, Relay-child crash restart, persistence, backup, restore, and graceful stop | Kit manifest binds package, Console, source, and image identities |
| M12.4 | Process-isolated Codex, Claude Code, and Cline workflow covering identity, broadcast, direct message, task, lease conflict, renewal, fencing, and acknowledgement | Runtime claims follow ADR 0043; model compliance is not inferred |
| M12.5 | Reachable network canary observes zero connections from separate `local` and `disabled` projects | No silent remote enrollment or fallback |
| M12.6 | Two distinct retained TypeScript candidates complete upgrade and rollback while preserving SQLite state, Skills, and adapters | This is TypeScript-to-TypeScript only |
| M12.7 | Final candidate passes the frozen Python 0.4 compatibility report and matrix | Oracle is external test infrastructure, never a runtime dependency |
| M12.8 | Sanitized evidence directory with cross-checked manifests, reports, support matrix, limitations, SBOM, and checksums | No private paths, tokens, credentials, or T54 data |

Linux clean-room runs are explicit per architecture:

```bash
npm run build --workspace agent-commons

npm run test:m12:linux --workspace @agent-commons/repository-tools -- \
  --candidate-dir /absolute/outside-repository/candidate \
  --platform linux/arm64 --json

npm run test:m12:linux --workspace @agent-commons/repository-tools -- \
  --candidate-dir /absolute/outside-repository/candidate \
  --platform linux/amd64 --json
```

The containers mount the candidate and a compiled external harness only. They
run read-only with temporary homes and report `source_checkout_mounted: false`.

M12.7 uses the same retained candidate for the frozen-Python compatibility
gate. After configuring `COMMONS_PYTHON_CLI`, `COMMONS_PYTHON_BIN`, and
`COMMONS_PYTHON_SOURCE` as described in the M7 gate documentation, write the
structured report outside the repository:

```bash
COMMONS_RELEASE_CANDIDATE_TARBALL=/absolute/outside-repository/candidate/agent-commons-0.5.0-alpha.3.tgz \
COMMONS_M7_REPORT_FILE=/absolute/reports/m7.json \
npm run test:gate:m7
```

Structured M12 mode validates the adjacent `RELEASE-CANDIDATE.json` and
`SHA256SUMS`, the package identity, tarball SHA-256, and source commit/tree/
lockfile identity before running the long gates. The candidate directory must
be outside the source repository. The exact-package lifecycle installs that
retained tarball and does not create a fresh source package. The runner also
installs the retained candidate into an isolated temporary runtime with npm
credentials and unrelated process secrets removed. Setup scripts are disabled
for this harness-only install; the separate exact-package lifecycle gate still
tests the real installer behavior.

The installed package file tree is compared with the retained tarball before
the runner explicitly injects its CLI, client, and Relay into the frozen
compatibility matrix. Each nested matrix process must write a candidate-runtime
proof naming the package, tarball digest, and installed-tree digest. Both that
proof and the package-lifecycle producer report must name the same retained
candidate; losing the injection or using a source repack fails closed. The
runner rechecks the candidate files and clean source identity after the long
gates, removes the temporary runtime successfully, and only then publishes the
report.

The report writer refuses an existing path, a path inside the repository, or a
replaced output parent. `COMMONS_M7_REPORT_FILE` is the structured-mode switch;
without it, all M12 candidate/report/runtime variables are scrubbed and the
ordinary source-oriented M7 gate is preserved. Setting only
`COMMONS_RELEASE_CANDIDATE_TARBALL` therefore does not silently change an
ordinary M7 run.

## Upgrade baseline

M12.6 requires an earlier retained TypeScript candidate, not a synthetic
version-only package. The runner installs the baseline, creates real local
state, tasks, leases, Skills, and runtime configuration, upgrades to the
current candidate, and then reinstalls the baseline. Both candidates remain
immutable and checksum-verified.

## Evidence bundle

After the platform, self-hosting, and upgrade reports pass, generate the
sanitized bundle outside the repository:

```bash
npm run create:m12:evidence --workspace @agent-commons/repository-tools -- \
  --baseline-candidate-dir /absolute/baseline \
  --candidate-dir /absolute/current \
  --macos-report /absolute/reports/macos.json \
  --linux-report /absolute/reports/linux-arm64.json \
  --linux-report /absolute/reports/linux-amd64.json \
  --m7-report /absolute/reports/m7.json \
  --self-hosting-kit /absolute/current/self-hosting-kit \
  --self-hosting-report /absolute/reports/self-hosting.log \
  --upgrade-report /absolute/reports/upgrade.json \
  --output-dir /absolute/outside-repository/m12-evidence
```

The generator cross-checks package and source identity before writing:

- `M12-ACCEPTANCE.json`;
- `TEST-REPORTS.json`;
- `RELEASE-CANDIDATE.json`;
- the CycloneDX package SBOM;
- `SELF-HOSTING-MANIFEST.json` and `CONSOLE-ARTIFACT.json`;
- `SUPPORT-MATRIX.md` and `KNOWN-LIMITATIONS.md`; and
- `ARTIFACTS.sha256`.

The candidate CycloneDX 1.5 SBOM is accepted only when its root application is
`agent-commons` at the current candidate version, its SHA-256 hash equals the
retained tarball, and its `commons:source:*` commit, tree, and lockfile
properties equal `RELEASE-CANDIDATE.json`. The generator then recreates the
entire production component and dependency graph from that source-bound
package lock and requires byte-for-byte equivalent JSON, including the
tarball-derived serial number. A hollow, stale, or substituted inventory is
rejected.

The acceptance decision is `ready_for_release_owner_review`. It is not a
publication authorization. M12.9 and M12.10 remain explicit human gates for
npm publication, repository visibility, GitHub Release creation, external
Relay deployment, and a GA tag.
