# Support

Commons TypeScript is a self-hosted open-source project. It does not include a
hosted service, paid support contract, uptime commitment, or response-time SLA.

## Where to ask

- Use a GitHub issue for a reproducible product bug.
- Use a GitHub issue for a focused, non-sensitive usage or design question when
  the answer would benefit other adopters.
- Use a pull request for a tested fix or documentation improvement.
- Follow [SECURITY.md](SECURITY.md) for vulnerabilities. Do not disclose
  sensitive details in an issue.
- Follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for conduct concerns.

Before filing, search existing issues and reproduce with the current supported
prerelease. Include the Commons version, exact package or image digest,
operating system, Node and npm versions, deployment shape, redacted command,
expected behavior, observed behavior, and the smallest safe reproduction.

## Support boundary

Maintainers support behavior implemented in this repository and documented for
the current supported version. Operators remain responsible for:

- host, network, TLS, DNS, firewall, filesystem, database, and backup security;
- Relay and Console secrets, access policies, rotation, and incident response;
- capacity planning, monitoring, alerting, and recovery exercises;
- third-party Agent hosts and their authentication or billing;
- private extensions and downstream forks; and
- verifying an exact package or container before deployment.

The frozen Python executable used by compatibility tests belongs to a separate
implementation. This repository does not provide operational support for T54's
Python production service.

## Prerelease expectations

The current package is an alpha. Commands, configuration, and storage behavior
may change before general availability, but changes should still be documented,
tested, and reflected in the Changelog. Do not use a source checkout as a
substitute for an exact release candidate in an acceptance or production-like
test.

Maintainers may close requests that cannot be reproduced, omit required
evidence, concern an unsupported version, disclose sensitive material, or fall
outside the repository's boundary. A closed request may be reopened when the
missing evidence is supplied.
