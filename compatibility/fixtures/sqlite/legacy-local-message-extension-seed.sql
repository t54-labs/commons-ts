-- Synthetic Python 0.4 local rows for the additive TypeScript message migration.
-- Expected migration: preserve the base schema, capture direct and legacy
-- broadcast audiences, and convert global ACK state into compatible receipts.
INSERT INTO schema_meta(key, value) VALUES('schema_version', '1');

INSERT INTO agents(agent_id, runtime, status, registered_at, heartbeat_at)
VALUES
  ('sender', 'codex', 'online', '2026-08-05T00:00:00Z', '2026-08-05T00:00:00Z'),
  ('reader', 'codex', 'online', '2026-08-05T00:00:00Z', '2026-08-05T00:00:00Z'),
  ('late', 'codex', 'online', '2026-08-05T00:02:00Z', '2026-08-05T00:02:00Z');

INSERT INTO message_threads(thread_id, subject, created_at)
VALUES('thread_legacy', 'legacy', '2026-08-05T00:01:00Z');

INSERT INTO messages(
  message_id, thread_id, sender_agent_id, recipient_agent_id, body, acked_at, created_at
)
VALUES
  (
    'msg_direct', 'thread_legacy', 'sender', 'reader', 'direct',
    '2026-08-05T00:01:30Z', '2026-08-05T00:01:00Z'
  ),
  (
    'msg_broadcast', 'thread_legacy', 'sender', NULL, 'broadcast',
    '2026-08-05T00:01:40Z', '2026-08-05T00:01:00Z'
  );
