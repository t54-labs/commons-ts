# ADR 0006: Undici 8 Behind the Relay Client Interface

- Status: Accepted with durable-streaming gates
- Date: 2026-08-05
- Roadmap: M7.1-M7.5

## Context

The Relay client must preserve the Python HTTP contract while adding explicit
timeouts, bounded responses, safe retries, proxy support, and a transport
lifecycle that can later host durable SSE. Node's global `fetch` does not give
Commons an owned connection lifecycle, and proxy behavior can vary with
process flags and global dispatcher configuration.

Undici exposes the fetch contract together with owned dispatchers,
`EnvHttpProxyAgent`, cancellation, and explicit close semantics on the Node 24
runtime selected by ADR 0001.

Primary references:

- <https://undici.nodejs.org/>
- <https://github.com/nodejs/undici>

## Decision

1. Pin Undici 8.10.0 inside the single `agent-commons` package.
2. Hide Undici behind the internal `RelayClient` interface. CLI, runtime
   adapters, and domain modules do not receive dispatchers or Undici types.
3. Give each client one direct dispatcher and one environment-proxy
   dispatcher, and close both through `RelayClient.close()`.
4. Select the direct dispatcher for literal `localhost`, IPv4 loopback, IPv6
   loopback, and IPv4-mapped loopback addresses. Do not perform reverse DNS.
5. Use the environment-proxy dispatcher for non-loopback Relay URLs while
   honoring `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` in either case style.
6. Do not mutate Undici's global dispatcher or process proxy variables.
7. Use a 10-second timeout per attempt and a 16 MiB bounded JSON response by
   default. Both limits remain injectable for fault tests and operators.
8. Retry only safe reads by default. Explicitly idempotent operations such as
   an Agent heartbeat may opt in. Registration and other new-object writes do
   not retry automatically.
9. Retry only connection failures, timeouts, and HTTP 502, 503, or 504 with a
   short bounded delay sequence. Relay policy and validation responses never
   retry.
10. Preserve Relay error codes, source, details, and remediation without
    including bearer tokens, proxy credentials, or raw response bodies.
11. Prefer the bearer-authenticated `/v1/events` stream. When that endpoint is
    absent, negotiate the frozen Python 0.4 Console session and subscribe to
    `/v1/console/events` with the same durable event cursor. Remote config may
    provide a separate Console token environment variable or private token file
    for Python Relays that do not share Relay and Console credentials.
12. Validate every event against the shared TypeBox wire schema before it
    reaches a subscriber. A wire `id` and JSON `event_id` must agree.
13. Treat the stream as a notification path, not the source of truth. Persist a
    per-remote, per-Project, per-subscriber cursor and perform full durable-state
    reconciliation at startup and after every reconnect.
14. Allow only one live process to own a subscriber cursor. Serialize the
    shared cursor file across processes and advance it only after idempotent
    event application, before any delivery acknowledgement.

## Evidence

The initial identity client proves through real loopback sockets:

- authenticated status, registration, listing, and heartbeat;
- client-side Project mismatch rejection;
- stable Relay authentication and policy-denial errors;
- loopback reachability with a deliberately unusable proxy and empty
  `NO_PROXY`;
- bounded 502/503/504 retries, response-size rejection, and timeout failure;
- dispatcher cleanup after every test;
- strict SSE framing, UTF-8, event-size, runtime-schema, and cancellation
  handling;
- duplicate suppression, cursor-before-ack ordering, transient reconciliation
  retry, bounded early-EOF backoff, and single-subscriber ownership;
- Relay restart with durable replay against the same SQLite database;
- TypeScript event subscription against both the TypeScript Relay and a real
  frozen Python 0.4.0 Relay process;
- authenticated lease acquire, list, conflict, renew, and idempotent release
  over real loopback HTTP with strict Project and fencing context;
- fail-closed validation of malformed lease responses and shell-safe conflict
  guidance rewritten with the actual remote and Project; and
- the TypeScript Relay client completing the fenced lease lifecycle against a
  real frozen Python 0.4.0 Relay process; and
- Python 0.4 and TypeScript CLI processes each completing acquire, list, renew,
  and release against both Python 0.4 and TypeScript Relay processes.

The tests live in `packages/agent-commons/test/remote-client.test.ts`,
`packages/agent-commons/test/remote-lease-client.test.ts`,
`packages/agent-commons/test/relay-lease-http.test.ts`, and
`packages/agent-commons/test/relay-identity-matrix.test.ts`, with CLI behavior
covered by `packages/agent-commons/test/cli-remote-lease.test.ts`.

## Remaining acceptance gates

- Implement the concrete inbox, task, and lease reconciliation service behind
  the tested subscriber callback.
- Package the subscriber as an independently supervised process and prove
  recovery after process restart and machine sleep/wake.
- Prove proxy authentication, TLS errors, cancellation, malformed UTF-8,
  chunked oversized responses, and graceful shutdown with live requests.
- Extend the process matrix as task, Console, and audit endpoint families land.
- Retain SSE behind the transport-neutral durable cursor contract, as decided
  by ADR 0025. Reopen WebSocket only for a measured interoperability problem or
  a concrete bidirectional product requirement.

## Alternatives considered

### Node global `fetch`

Rejected as the owned client implementation because proxy behavior depends on
global process configuration and there is no client-scoped dispatcher
lifecycle. It remains suitable for unrelated one-off tests.

### Direct `node:http` and `node:https`

Rejected because Commons would own connection pooling, proxy tunneling,
cancellation, redirects, body streaming, and future event-stream plumbing.

## Rollback

Replace Undici only behind `RelayClient`, then rerun the proxy, timeout,
response-bound, durable replay, package, and four-way interoperability gates.
