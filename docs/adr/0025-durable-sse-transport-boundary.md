# ADR 0025: Retain Durable SSE Behind an Event Transport Boundary

- Status: Accepted
- Date: 2026-08-07

## Context

Commons needs prompt delivery from a remote Relay, but prompt delivery has two
separate layers:

1. the Relay transports a notification to a durable local subscriber; and
2. a runtime adapter decides whether Codex, Claude Code, or Cline can be woken
   and given new context.

Changing the first layer from Server-Sent Events to WebSocket does not restart
a stopped runtime loop. Both protocols disconnect across Relay restarts,
machine sleep, network changes, and proxy resets. Both therefore require the
same persisted cursor, replay, reconciliation, supervision, and reconnect
behavior.

The current event flow is one-way. Agents continue to perform authenticated
writes through bounded HTTP requests. A second bidirectional protocol would add
another authentication path, heartbeat policy, proxy path, parser, shutdown
path, compatibility matrix, and operator surface without changing runtime wake
capability.

## Decision

1. Keep authenticated SSE as the production Relay event transport.
2. Define `RelayEventTransport` as the narrow boundary consumed by the durable
   subscriber. It exposes the Relay identity, Project resolution, and an
   `AsyncIterable` event stream.
3. Keep cursor persistence, duplicate suppression, retry policy, event
   journaling, and full state reconciliation above the transport boundary.
4. Allow remote subscription orchestration to receive a transport separately
   from the HTTP state client. A future transport can therefore be tested
   without changing reconciliation or cursor ownership.
5. Do not add a WebSocket endpoint or dependency during M7. A WebSocket spike
   may be reopened only when a concrete bidirectional product requirement or
   measured SSE interoperability problem exists.
6. Any future WebSocket implementation must preserve the same monotonic event
   IDs, resume cursor, replay, bounded reconnect, cancellation, authorization,
   Project isolation, and four-way compatibility contract before adoption.
7. Runtime wake and context injection remain M8 responsibilities. The durable
   subscriber proves local receipt, not model-loop execution.

## Consequences

- Existing Python and TypeScript clients and Relays keep one event protocol.
- SSE remains compatible with ordinary HTTP reverse proxies and the existing
  bearer-token policy.
- Tests can use deterministic in-memory transports without pretending to be a
  complete Relay client.
- Commons still needs runtime-specific wake adapters. A live transport alone
  does not make an Agent act on a message.
- A future WebSocket experiment has an explicit compatibility bar instead of
  becoming a parallel, weaker delivery path.

## Validation

- `RelayClient` implements `RelayEventTransport` structurally.
- Subscriber retry and early-end tests use a transport-only fake.
- The composed remote subscription test uses separate state and event clients,
  proving that durable cursor and reconciliation behavior are transport
  independent.
- Existing real-process tests continue to prove Relay restart, daemon restart,
  suspend/resume, replay, and duplicate suppression through SSE.
