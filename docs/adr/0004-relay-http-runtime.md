# ADR 0004: Fastify 5 Behind the Relay Server Interface

- Status: Accepted with streaming and deployment gates
- Date: 2026-08-05
- Roadmap: M1.4, M7

## Context

The Relay must preserve the Python HTTP contract while adding a maintainable
server lifecycle, runtime validation, durable event delivery, graceful stop,
and production observability. The framework is an implementation detail: core
coordination, transaction semantics, error codes, and protocol fixtures must
remain independently testable.

Fastify 5 supports Node.js 20 and newer, has a documented lifecycle and
TypeScript interface, and uses JSON Schema for request and response handling.
The official documentation also exposes explicit body limits and documents
`reply.hijack()` for raw streaming where the normal response lifecycle is not
appropriate.

Primary references:

- <https://fastify.dev/docs/latest/Reference/>
- <https://fastify.dev/docs/latest/Reference/Server/>
- <https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/>
- <https://fastify.dev/docs/v5.0.x/Guides/Migration-Guide-V5/>

## Decision

1. Pin Fastify 5.11.2 inside the single `agent-commons` package.
2. Hide the framework behind the internal `RelayServer` interface. Handlers,
   CLI code, and tests do not receive Fastify instances.
3. Bind to `127.0.0.1` by default. A public bind remains an explicit operator
   choice and still requires a bearer token.
4. Keep the 1 MiB Python request-body limit and map framework failures into the
   stable Commons Relay error envelope.
5. Require constant-time bearer-token comparison for every `/v1/*` operation
   except explicitly public health checks.
6. Reconcile the body or query Project with `X-Commons-Project` before calling
   storage. Conflicting or absent context fails closed.
7. Add response security headers centrally and keep handlers limited to
   transport reconciliation plus one semantic storage operation.
8. Test release behavior over a real loopback TCP socket. Fastify injection is
   useful for narrow unit feedback but cannot satisfy an end-to-end gate.
9. Disable Ajv type coercion. Wire values retain their JSON types, endpoint
   schemas reject malformed fields, and explicit domain parsers own every
   accepted string-to-number conversion.
10. Do not expose Fastify plugins or types through the public npm interface.

## Evidence

The accepted identity slice runs under Node.js 24.14.0 and proves through a
real `127.0.0.1` socket:

- unauthenticated health and authenticated Relay routes;
- Agent registration, listing, heartbeat, and status against real SQLite;
- body/header Project reconciliation and mismatch rejection;
- endpoint-specific lease validation that rejects object-shaped identifiers,
  unsupported fields, and non-decimal fencing strings without mutating them;
- a stable 413 envelope at the 1 MiB body limit;
- cache prevention and MIME-sniffing response headers;
- authenticated not-found behavior and graceful server close.

The test lives in
`packages/agent-commons/test/relay-http.test.ts`.

## Remaining acceptance gates

This ADR does not claim that the full Relay is complete. Before release, tests
must still prove:

- SSE event IDs, replay, keepalive, disconnect cleanup, and bounded sessions;
- stop behavior while requests and streams are active;
- reverse-proxy headers, TLS termination assumptions, and loopback proxy
  bypass from the client;
- malformed UTF-8, chunked bodies, invalid content lengths, slow clients, and
  cancellation;
- complete request and response schemas for every route;
- production-shaped event-loop latency while synchronous SQLite work runs.

If storage blocks the event loop beyond the accepted budget, a dedicated
worker owns each complete transaction-scoped operation. SQL calls are never
split across worker RPCs.

## Alternatives considered

### Node.js `http`

It offers exact low-level control but would make Commons own routing, body
limits, lifecycle hooks, schema integration, and error plumbing. That extra
surface does not improve the coordination model.

### Express

Rejected because the selected design benefits from Fastify's first-class JSON
Schema lifecycle and explicit server hooks.

## Rollback

The framework can be replaced behind `RelayServer` only after the replacement
passes the same real-socket, protocol, stream, proxy, shutdown, and package
matrix.
