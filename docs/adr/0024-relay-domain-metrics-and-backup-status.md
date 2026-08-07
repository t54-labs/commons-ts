# ADR 0024: Relay Domain Metrics and Verified Backup Status

- Status: Accepted
- Date: 2026-08-07

## Context

HTTP latency alone cannot distinguish a healthy coordination workload from a
Relay that is accumulating heartbeat failures, lease contention, or slow
SQLite writes. Operators also need to know whether a recoverable backup exists
without exposing private Project, Agent, resource, or message data.

Metrics must remain bounded. Agent IDs, Project IDs, handles, contact codes,
resource names, task IDs, message IDs, and error text would create both a
privacy leak and unbounded Prometheus cardinality.

## Decision

1. Time the synchronous SQLite transaction owned by each Relay mutation route.
   Use only the fixed operations `agent_register`, `agent_heartbeat`,
   `message_send`, `message_ack`, `task_create`, `task_update`,
   `lease_acquire`, `lease_renew`, and `lease_release`.
2. Classify outcomes as `success`, `denied`, or `error`. A policy denial is not
   counted as an internal database error.
3. Publish transaction totals and a fixed-bucket duration histogram. The only
   labels are operation and outcome.
4. Count successful Agent heartbeats under the fixed statuses `online`, `busy`,
   `idle`, and `offline`.
5. Count lease acquisition denials as `same_holder` or `other_holder`. Never use
   the requested resource or holder identity as a label.
6. Expose aggregate totals in authenticated `GET /v1/operations`; expose the
   counters and histograms in authenticated `GET /metrics`. The counters are
   process-local and reset on restart.
7. A Relay backup is successful only after the online SQLite copy completes,
   the copy passes `PRAGMA integrity_check`, a completion timestamp is written
   into the backup, and the modified copy passes integrity check again. Only
   then write the same timestamp into the live Relay metadata.
8. Remove an invalid backup artifact and leave the previous live completion
   timestamp unchanged.
9. Report backup state as `missing`, `current`, `stale`, or `unknown`, together
   with last success time, age, and policy age. Backup state is operational
   evidence, not a public readiness requirement.
10. Default the policy age to 24 hours. A self-hosted Relay may set
    `COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS` between 60 seconds and 365 days.

## Compatibility

Existing HTTP responses are unchanged except for additive authenticated
operations fields and new metrics. The backup receipt is an additive
`relay_meta` key that Python 0.4 preserves. Missing backups do not make the
Relay unavailable, so existing deployments do not change readiness merely by
upgrading.

## Validation

- Real HTTP tests record successful and denied lease transactions, both
  conflict kinds, a busy heartbeat, and a message transaction.
- Tests assert exact aggregate counts, fixed Prometheus labels and buckets, and
  absence of tokens, message bodies, Agent IDs, and resource IDs.
- Real SQLite tests prove missing, current, and stale states and verify that the
  backup copy carries its own successful integrity receipt.
