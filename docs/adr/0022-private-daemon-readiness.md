# ADR 0022: Private Daemon Diagnostics and Aggregate Readiness

## Status

Accepted for the TypeScript migration.

## Context

`commonsd` binds to loopback, but loopback is not an authorization boundary.
Other local processes can make HTTP requests, and on some systems another user
can reach a loopback port. The subscription status contains private remote,
project, subscriber, and Agent identifiers. The original implementation also
treated any object returned by `/subscriptions` as healthy, even when the
registry failed or every configured worker was unavailable.

The frozen Python daemon health contract must remain usable by Python and
TypeScript controllers during migration.

## Decision

1. Preserve `GET /health` as the liveness and process-identity endpoint. It
   remains unauthenticated and returns only `ok` and the TypeScript daemon PID.
2. Add unauthenticated `GET /ready` with aggregate counts only. It exposes
   configured, running, reconnecting, and degraded worker counts. It never
   exposes remote names, project names, subscriber IDs, Agent IDs, cursors,
   timestamps, or errors from external systems.
3. Readiness is false during startup or shutdown, when the private target
   registry cannot be read, when expected workers are absent or starting, or
   when any worker is reconnecting or degraded. HTTP 503 carries one bounded
   reason code.
4. Protect detailed `GET /subscriptions` with a daemon-specific bearer token.
   Generate 32 random bytes only after the daemon has bound its port, write the
   base64url token atomically to `~/.commons/commonsd.token` with mode `0600`,
   hold the expected value in memory, and remove only the owned token during
   shutdown. The daemon token is independent from every Relay credential.
5. The TypeScript CLI reads the token file automatically. Users and runtime
   adapters do not pass or display it. Missing, malformed, or mismatched tokens
   never appear in errors or logs.
6. A detailed status response is valid only when it has the supported schema,
   bounded counters, readiness flag, registry error code, and worker array.
   `remote subscribe status` exits non-zero when readiness is false.
7. `remote subscribe add` waits a bounded period for a newly configured worker
   to become ready. A persisted target may remain for supervised retry when the
   Relay is unavailable, but the command reports the degraded result instead of
   claiming success.
8. A healthy Python 0.4 daemon returning 404, or an earlier TypeScript daemon
   returning the old incompatible status shape, may be replaced only through
   the existing PID, process-command, and health identity checks. Authentication
   failures and unsafe process identities are never replacement authority.
9. Report the remote-subscription registry schema version in detailed status.
   Unsupported versions fail daemon startup; runtime registry failures make
   readiness false without exposing exception text publicly.

## Compatibility

Python health, PID, signal, log, and stop behavior remains compatible. The
detailed subscription endpoint and readiness endpoint are TypeScript-only
extensions. The private token is local control-plane state, not a user identity
or Relay enrollment credential.

## Validation

Real child-process tests prove token permissions and cleanup, unauthenticated
and wrong-token rejection, aggregate readiness privacy with a real Agent and
Project, registry failure to HTTP 503 and CLI exit 2, dynamic target recovery,
Python daemon replacement, Python-controller shutdown, Relay restart, daemon
restart, and suspend/resume behavior.
