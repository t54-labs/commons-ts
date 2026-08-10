# ADR 0037: Release-bound daemon reuse

## Status

Accepted on 2026-08-09.

## Context

The daemon PID marker binds a numeric PID to an operating-system process-start
token. That prevents accidental PID reuse, but the token is derived from
observable process metadata. A local process can therefore forge a marker that
points at an unrelated same-user process. A marker is evidence of continuity,
not sufficient authorization to send a signal.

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
7. Keep markerless Python compatibility on the legacy capability path. A
   markerless TypeScript daemon can be independently recognized and stopped,
   but its loaded package version is unprovable, so never reuse it. Replace it
   once with the current release and a version 2 marker. Package uncertainty
   never grants authority to stop an unowned process.
8. Publish PID and marker files through the shared private flushed atomic-file
   protocol.
9. Before reusing or signaling a marker-owned TypeScript process, additionally
   prove either that its inspected command loads the canonical packaged
   `commonsd` entrypoint or that it answers an authenticated private
   `/control/identity` challenge with the expected PID. Markerless legacy
   processes retain their existing command, home, and health proof.
10. Keep the process token check immediately before every signal. The marker
    prevents PID reuse only after independent daemon ownership has succeeded.

## Consequences

- Upgrading the npm package cannot silently leave a previous release running
  behind a healthy endpoint.
- The first start after upgrading a version 1 TypeScript daemon performs one
  safe restart; a markerless TypeScript daemon follows the same replacement
  path. Subsequent starts reuse the version 2 marker.
- Python production and markerless Python interoperability remain unchanged.
- A forged marker and PID file cannot make `daemon stop` signal a harmless
  process that neither runs the Commons entrypoint nor answers the private
  identity challenge.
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
markerless TypeScript replacement, malformed PID cleanup, unrelated-process
refusal, and graceful signal exit.

The same suite forges a syntactically valid version 2 marker from the observable
PID/start token of a harmless live Node process. Stop refuses ownership and the
process remains alive. Healthy daemons expose the authenticated identity route;
stopped daemons remain terminable through exact entrypoint evidence.
