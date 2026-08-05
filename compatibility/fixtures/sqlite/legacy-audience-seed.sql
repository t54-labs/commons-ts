-- Apply after current-relay.sql.
-- Source case: test_relay_message_audience_migration_is_idempotent
-- Expected migration: backfill one audience row and receipt from the audit
-- event, write the migration marker, and remain idempotent on a second run.
INSERT INTO agents(
  project_id,
  agent_id,
  runtime,
  status,
  registered_at,
  heartbeat_at
) VALUES(
  'fixture-project',
  'fixture-sender',
  'codex',
  'online',
  '2026-01-01T00:00:00Z',
  '2026-01-01T00:00:00Z'
);

INSERT INTO agents(
  project_id,
  agent_id,
  runtime,
  status,
  registered_at,
  heartbeat_at
) VALUES(
  'fixture-project',
  'fixture-reader',
  'claude-code',
  'online',
  '2026-01-01T00:00:00Z',
  '2026-01-01T00:00:00Z'
);

INSERT INTO messages(
  message_id,
  project_id,
  thread_id,
  sender_agent_id,
  message_type,
  body,
  acked_at,
  created_at
) VALUES(
  'fixture-message',
  'fixture-project',
  'fixture-thread',
  'fixture-sender',
  'broadcast',
  'Synthetic audience fixture',
  '2026-01-02T00:01:00Z',
  '2026-01-02T00:00:00Z'
);

INSERT INTO audit_events(
  project_id,
  event_type,
  actor_agent_id,
  payload,
  created_at
) VALUES(
  'fixture-project',
  'message.acked',
  'fixture-reader',
  '{"message_id":"fixture-message"}',
  '2026-01-02T00:01:00Z'
);

