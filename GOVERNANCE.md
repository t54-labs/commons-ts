# Governance

Commons TypeScript is an open-source project initially stewarded by T54 Labs.
Technical decisions, contribution history, and release evidence live in this
repository. The project is an independent TypeScript implementation for teams
that want a TypeScript-native Commons stack. T54's production service remains
on its Python implementation.

## Roles

### Users

Users operate Commons, report problems, request features, and share adoption
evidence. No repository permission is required.

### Contributors

Contributors improve code, tests, documentation, designs, or issue analysis.
Contributor status is earned by participation and does not grant repository
access.

### Reviewers

Reviewers have demonstrated expertise in one or more ownership areas. They may
be asked for domain approval but do not necessarily have merge or release
permission. Reviewers are recorded through sustained public review activity,
not a permanent title granted by a single pull request.

### Maintainers

Maintainers triage issues, uphold project boundaries, approve architectural
decisions, merge pull requests, manage repository settings, and nominate
reviewers or new maintainers. Maintainers are expected to review evidence, not
only code shape, and to recuse themselves from conflicts of interest.

### Release maintainers

A maintainer is explicitly assigned release responsibility for a version.
That temporary responsibility includes freezing scope, checking exact
artifacts, authorizing the signed tag, and recording publication evidence. It
does not allow bypassing review or release gates.

## Decision making

The normal process is lazy consensus:

1. state the problem and affected boundary in an issue or pull request;
2. gather evidence and domain review;
3. address objections or narrow the change;
4. record durable architecture decisions in an ADR; and
5. let a maintainer decide when reasonable concerns are resolved.

Ordinary changes require approval from at least one maintainer. Changes to
security boundaries, governance, release policy, public protocol behavior, or
durable storage require an approving maintainer who did not author the change
and the relevant domain reviewers. When two active maintainers are available,
those high-impact changes require two maintainer approvals.

If consensus cannot be reached, maintainers document the competing options,
risks, and decision. A contributor may request one appeal with new evidence.
Maintainer consensus after that review is final for the proposal.

## Repository access

The default branch should receive changes through reviewed pull requests, not
unreviewed direct pushes. Commit access is granted by maintainer consensus to a
contributor who has shown sustained technical judgment, reliable review,
security awareness, respectful participation, and stewardship across more than
one change.

A nomination should be visible to current maintainers and include examples of
the candidate's work. Access may be limited by role or ownership area. It may
be removed by maintainer consensus for prolonged inactivity, repeated policy
violations, security risk, or conduct enforcement. Emergency suspension may be
immediate and reviewed afterward.

No role is permanent, and employer affiliation alone does not create project
authority.

## Ownership and review

[Module ownership](docs/development/module-ownership.md) identifies the review
expertise required for each boundary. Ownership means responsibility for
review quality and operational consequences, not exclusive control over code.
Cross-boundary changes need each affected domain represented in review.

Architecture decisions follow the [ADR process](docs/development/adr-process.md).
Release authority and evidence follow the
[release process](docs/development/release-process.md).

## Transparency and exceptions

Project decisions should be explainable from issues, pull requests, ADRs,
release notes, and test evidence. Sensitive vulnerability and conduct reports
are the exception and remain private until coordinated disclosure or a safe
summary is possible.

An emergency security fix may use a private fork and abbreviated review, but it
must still receive an uninvolved maintainer review, preserve exact-artifact
evidence, and be documented publicly once disclosure is safe.
