# Security Policy

Commons coordinates coding Agents around repositories, credentials,
environments, databases, browser profiles, and other shared resources. Treat
authentication, authorization, lease fencing, audit integrity, storage,
runtime hooks, redaction, and package provenance as security boundaries.

## Supported versions

Commons TypeScript is currently prerelease software.

| Version | Security support |
| --- | --- |
| Current prerelease and `main` | Best-effort fixes while prerelease development is active |
| Older prereleases | Not supported; reproduce against the current prerelease first |
| Unreleased forks | Supported by the fork owner, not by this project |

Stable-version support periods will be documented before the first general
availability release. Self-hosters are responsible for applying supported
updates and protecting their Relay, Console, tokens, backups, and host.

## Report a vulnerability privately

Use GitHub Private Vulnerability Reporting through the repository's
**Security** tab when it is enabled. Include:

- the affected version, commit, package digest, or image digest;
- the affected trust boundary and deployment shape;
- a minimal reproduction that does not expose real credentials or private
  data;
- expected and observed behavior;
- impact, preconditions, and whether exploitation is active; and
- any proposed remediation or temporary containment.

If Private Vulnerability Reporting is not enabled, do not place sensitive
details in a public issue. This project does not claim an alternative private
email address. Wait for a private GitHub reporting channel to become available
or use an existing private relationship with a maintainer.

Public issues are appropriate only for non-sensitive security questions,
hardening ideas with no exploit details, or reports that are already safely
public. Never include tokens, cookies, private keys, recovery phrases,
credentials, private Relay URLs, personal data, or an unredacted database.

## Project response

Maintainers will acknowledge a private report when available, reproduce it,
classify affected versions and surfaces, and coordinate a fix and disclosure.
There is no guaranteed response-time SLA during prerelease development. A
reporter should not assume a fix is complete until the project publishes an
advisory or release evidence.

The project may request additional proof, assign a CVE through GitHub, prepare
a private fork, or coordinate a release date. Credit is offered unless the
reporter prefers anonymity or the report is not actionable.

## Disclosure expectations

Give maintainers a reasonable opportunity to investigate and ship a verified
fix before publishing exploit details. Maintainers should keep the reporter
informed of material status changes and should not delay disclosure solely to
avoid reputational impact.

## In scope

Security reports may cover:

- Relay and Console authentication or authorization bypass;
- cross-project or cross-Agent data exposure;
- lease-fencing, stale-owner, or replay failures that permit unsafe writes;
- audit-chain downgrade or attribution tampering;
- path traversal, symlink, hard-link, or unsafe file-permission behavior;
- runtime-hook or installer command injection;
- secret leakage through output, logs, artifacts, backups, or packages;
- denial of service with a practical remote or local-team attack path;
- dependency, npm package, container, checksum, SBOM, or provenance failures;
  and
- unsafe restore behavior that can corrupt or expose state.

Reports about a hosted service operated by another team belong to that
operator unless the root cause is in this repository. Vulnerabilities in
Codex, Claude Code, Cline, Node.js, npm, SQLite, or another dependency should
also be reported to the responsible upstream project.
