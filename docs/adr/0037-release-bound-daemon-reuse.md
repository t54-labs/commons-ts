# ADR 0037: Release-bound daemon reuse

## Status

Accepted on 2026-08-09.

## Context

The daemon PID marker binds a numeric PID to an operating-system process-start
token. That prevents PID reuse and unrelated-process signaling, but it does not
identify the Commons release running inside the trusted process.

After an npm upgrade, a healthy daemon from the previous release can continue
serving the new CLI. The CLI, Skill, and files on disk then report the new
version while passive subscriptions, runtime wake behavior, and SQLite access
still execute the old code. Health and capability endpoints cannot prove that
the process loaded the exact installed release when two releases expose the
same protocol shape.

## Decision

1. Preserve the decimal `commonsd.pid` file for Python compatibility.
2. Continue accepting version 1 TypeScript identity markers for exact process
   ownership and safe stop decisions.
3. Write version 2 markers containing the package version in addition to PID,
   process token, and creation time. npm versions are immutable release
   identities; development builds must be rebuilt and restarted explicitly.
4. Reuse a marker-owned TypeScript daemon only when its version 2 package
   version equals the controller package version and the existing process,
   PID-file, token, command, and health checks all pass.
5. Treat a valid version 1 marker or a different version 2 package as an
   outdated trusted daemon. Stop it through the existing exact process-token
   guard before starting the current release. If ownership or stop cannot be
   proved, fail closed and do not spawn a competing daemon.
6. Return bounded replacement evidence containing the old PID, nullable prior
   package version, and target package version.
7. Keep markerless Python and earlier markerless TypeScript compatibility on
   the legacy capability path. Package mismatch never grants authority to stop
   an unowned process.
8. Publish PID and marker files through the shared private flushed atomic-file
   protocol.

## Consequences

- Upgrading the npm package cannot silently leave a previous release running
  behind a healthy endpoint.
- The first start after upgrading a version 1 TypeScript daemon performs one
  safe restart; subsequent starts reuse the version 2 marker.
- Python production and markerless Python interoperability remain unchanged.
- A source checkout that changes code without changing its package version is
  not a release upgrade. Development commands must rebuild and restart the
  daemon, while published npm artifacts remain version-immutable.

## Evidence

`daemon-process.test.ts` starts a real background daemon, rewrites only its
owned marker to the valid version 1 format, invokes the shipping CLI again,
and proves the old exact process exits, a different PID becomes healthy, the
replacement reports both release identities, and the new marker carries the
current package version. Existing real-process tests retain healthy reuse,
unresponsive exact-process termination, markerless Python compatibility,
malformed PID cleanup, unrelated-process refusal, and graceful signal exit.
