# Relay Operational Observability

This gate covers the TypeScript Relay liveness, readiness, diagnostics,
metrics, request correlation, and structured-log contracts.

## Endpoints

| Endpoint | Authentication | Meaning |
| --- | --- | --- |
| `GET /health` | None | Process liveness only; frozen compatibility body |
| `GET /ready` | None | Coarse database and migration readiness; no private details |
| `GET /v1/operations` | Relay bearer token | Detailed bounded operational snapshot |
| `GET /metrics` | Relay bearer token | Prometheus text metrics with fixed labels and buckets |

Use the environment for the team token:

```bash
export COMMONS_RELAY_TOKEN="<private-team-token>"
commons relay serve --host 127.0.0.1 --port 8766
```

Example probes:

```bash
curl --fail http://127.0.0.1:8766/health
curl --fail http://127.0.0.1:8766/ready
curl --fail \
  --header "Authorization: Bearer ${COMMONS_RELAY_TOKEN}" \
  http://127.0.0.1:8766/v1/operations
curl --fail \
  --header "Authorization: Bearer ${COMMONS_RELAY_TOKEN}" \
  http://127.0.0.1:8766/metrics
```

Do not use `/health` as a rollout readiness gate. Use `/ready`, and use the
authenticated operational snapshot when a deployment needs the exact reason.

## Privacy and cardinality

Packaged Relay logs are newline-delimited JSON on stderr. Their schema is an
allowlist; it cannot contain headers, cookies, tokens, query objects, request
bodies, SQL values, local paths, project names, or Agent data. Metrics use only
HTTP method, static route template, status class, and fixed latency buckets.

## Automated evidence

Run the focused gate with the supported Node runtime:

```bash
npm run build --workspace agent-commons
npx vitest run \
  packages/agent-commons/test/relay-observability.test.ts \
  packages/agent-commons/test/relay-http.test.ts \
  packages/agent-commons/test/relay-sse.test.ts \
  packages/agent-commons/test/relay-store.test.ts
```

The gate uses real loopback HTTP and real SQLite. It proves:

- exact legacy health behavior plus server-generated request IDs;
- readiness success and HTTP 503 after database loss;
- authenticated details and metrics;
- active SSE gauge transitions;
- fixed request and duration metric dimensions;
- explicit schema version persistence and future-version refusal;
- token and request-content absence from logs and metrics.

Metrics reset when the Relay process restarts. Durable events, messages,
receipts, tasks, and leases remain authoritative in SQLite.
