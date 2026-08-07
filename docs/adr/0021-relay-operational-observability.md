# ADR 0021: Relay Operational Observability

## Status

Accepted for the TypeScript migration.

## Context

The frozen Relay exposes an unauthenticated `GET /health` response, but that
response only proves that an HTTP process can answer. It does not prove that
SQLite is open, required migrations are complete, or coordination requests are
safe to accept. The Relay also needs request correlation, redacted structured
logs, bounded metrics, and active SSE subscriber evidence without exposing
tokens, message content, private paths, Agent identities, or project names.

## Decision

1. Preserve `GET /health` byte-for-byte as the public liveness contract:
   `{ "ok": true, "service": "commons-relay" }`.
2. Add a public, detail-free `GET /ready`. Readiness requires an available
   SQLite connection, WAL mode, foreign keys, the configured busy timeout, the
   supported TypeScript schema version, and every expected migration marker.
   Failure returns HTTP 503 and one bounded reason code.
3. Add authenticated `GET /v1/operations`. It reports database configuration,
   schema and migration counts, active SSE streams, and bounded request
   counters. It never reports the database path, SQL, tokens, message bodies,
   Agent identifiers, project identifiers, or resource names.
4. Add authenticated `GET /metrics` using Prometheus text format. Metric labels
   are restricted to HTTP method, static route template, status class, and
   fixed latency buckets. Dynamic URLs, IDs, handles, projects, messages, and
   resources are never metric labels.
5. Generate a server-owned UUID request ID for every request and return it in
   `X-Request-ID`. Do not trust a caller-provided request ID.
6. Emit allowlisted JSON log records from the packaged `commons relay serve`
   process. Records contain timestamp, process role, protocol version, event,
   request ID, static route, status, bounded duration, and error code where
   applicable. The logger has no field capable of accepting headers, query
   objects, request bodies, environment objects, SQL parameters, or arbitrary
   exception text.
7. Store the additive TypeScript Relay schema version in
   `relay_meta.typescript_schema_version`. Reject malformed and future versions
   before serving. Existing Python databases have no version and are migrated
   transactionally; Python preserves the additive metadata row.
8. Observability failures are non-fatal. A failing log sink cannot make Relay
   coordination unavailable. Metrics are process-local and reset on restart;
   durable coordination evidence remains in SQLite and audit events.

## Security boundary

Liveness and coarse readiness are public so an orchestrator can probe them
without distributing the team Relay credential. Detailed operations and
metrics require the existing trusted-team bearer token. Operators should pass
that token through `COMMONS_RELAY_TOKEN`; command-line token arguments remain a
compatibility surface and are not the recommended production path.

## Compatibility

The health body and every existing `/v1` response remain unchanged. New
headers, endpoints, metadata rows, and logs are additive. Python 0.4 clients do
not consume them. A TypeScript process refuses a future TypeScript schema
version instead of attempting an unsafe downgrade.

## Validation

The loopback HTTP suite proves exact health compatibility, readiness success
and failure, authentication, schema-version refusal, request IDs, active SSE
counts, fixed metric labels and buckets, structured lifecycle logs, and absence
of Relay tokens and request content from logs and metrics.

## Remaining M7.13 work

This ADR is the base observability decision. Durable subscriber state and
recovery are covered by ADR 0020, daemon readiness and privacy by ADR 0022,
strict remote Doctor behavior by ADR 0023, and bounded domain metrics plus
verified backup status by ADR 0024. ADR 0025 retains SSE behind a narrow event
transport boundary; that decision does not change this observability contract.
