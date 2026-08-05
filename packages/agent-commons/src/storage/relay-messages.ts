import type Database from "better-sqlite3";
import {RelayDenied, RelayError} from "../contracts/index.js";
import {utcTimestamp} from "../core/index.js";
import type {CommonsIdPrefix, DateFactory} from "../core/index.js";

const INBOX_SERVER_LIMIT = 200;
const ACTIVE_AGENT_SECONDS = 30 * 60;

export type RelayMessagePayload = Readonly<Record<string, unknown>>;

export interface RelayMessageRecord {
  message_id: string;
  project_id: string;
  thread_id: string;
  sender_agent_id: string | null;
  recipient_agent_id: string | null;
  message_type: string;
  audience_policy: string;
  body: string;
  acked_at: string | null;
  created_at: string;
}

export interface RelayInboxMessage extends RelayMessageRecord {
  message_sequence: number;
  acknowledged_by_agent: boolean;
}

export interface RelayInboxOptions {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string | null;
  beforeMessageId?: string | null;
}

export interface RelayInboxPage {
  requested_limit: number;
  effective_limit: number;
  server_limit: number;
  returned_count: number;
  has_more: boolean;
  window_complete: boolean;
  truncated: boolean;
  next_cursor: string | null;
}

export interface RelayInboxResult {
  messages: RelayInboxMessage[];
  page: RelayInboxPage;
}

export interface RelayMessageReceipt {
  agent_id: string;
  acked_at: string;
}

export interface RelayMessageArchive extends RelayMessageRecord {
  receipts: RelayMessageReceipt[];
  receipt_summary: {
    acked_count: number;
    eligible_agent_count: number;
    all_acked: boolean;
    audience_policy: string;
  };
}

export interface RelayMessageAck {
  ok: true;
  message_id: string;
  agent_id: string;
  acked_at: string;
  newly_acked: boolean;
}

export interface RelayMessageOperations {
  sendMessage(payload: RelayMessagePayload): RelayMessageRecord;
  fetchInbox(projectId: string, agentId: string, options?: RelayInboxOptions): RelayInboxResult;
  getMessage(projectId: string, messageId: string, agentId: string): RelayMessageArchive;
  ackMessage(messageId: string, agentId?: string | null, projectId?: string | null): RelayMessageAck;
}

export interface CreateRelayMessageOperationsOptions {
  database: Database.Database;
  now: DateFactory;
  makeId: (prefix: CommonsIdPrefix) => string;
  appendAudit(
    eventType: string,
    payload: Record<string, unknown>,
    createdAt: string,
    projectId: string,
    actorAgentId: string | null,
  ): void;
}

interface InboxRow extends RelayMessageRecord {
  message_sequence: number;
  receipt_acked_at: string | null;
}

function required(payload: RelayMessagePayload, key: string): string {
  const value = payload[key];
  if (value === null || value === undefined || value === "") {
    throw new RelayError(`missing required field: ${key}`);
  }
  return String(value);
}

function normalizeHandle(value: string): string {
  let handle = value.trim().toLowerCase();
  if (handle.startsWith("@")) handle = handle.slice(1);
  return Array.from(handle)
    .filter((character) => /^[\p{L}\p{N}]$/u.test(character) || ["-", "_", "."].includes(character))
    .join("");
}

function normalizeContactCode(value: string): string {
  let code = value.trim().toUpperCase();
  if (code.startsWith("#")) code = code.slice(1);
  return Array.from(code)
    .filter((character) => /^[\p{L}\p{N}]$/u.test(character))
    .join("");
}

function encodeInboxCursor(messageSequence: number): string {
  return Buffer.from(JSON.stringify({v: 1, before_sequence: messageSequence}), "utf8").toString(
    "base64url",
  );
}

function invalidCursor(cause?: unknown): RelayError {
  return new RelayError("invalid inbox cursor", {
    code: "invalid_cursor",
    remediation: "Use the next_cursor returned by the previous inbox response.",
    ...(cause === undefined ? {} : {cause}),
  });
}

function decodeInboxCursor(cursor: string): number | readonly [string, string] {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch (error: unknown) {
    throw invalidCursor(error);
  }
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as {v?: unknown}).v === 1 &&
    Number.isSafeInteger((value as {before_sequence?: unknown}).before_sequence) &&
    Number((value as {before_sequence: number}).before_sequence) > 0
  ) {
    return Number((value as {before_sequence: number}).before_sequence);
  }
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((item) => typeof item === "string" && item.length > 0)
  ) {
    return [String(value[0]), String(value[1])] as const;
  }
  throw invalidCursor();
}

function inboxLimit(value: number | undefined): number {
  if (value === undefined) return 50;
  if (!Number.isFinite(value)) throw new RelayError("invalid inbox limit", {code: "invalid_limit"});
  return Math.max(1, Math.trunc(value));
}

function record(row: unknown): RelayMessageRecord {
  return {...(row as RelayMessageRecord)};
}

export function createRelayMessageOperations(
  options: CreateRelayMessageOperationsOptions,
): RelayMessageOperations {
  const {database, now, makeId} = options;

  function resolveRecipient(projectId: string, recipient: string): string | null {
    const value = recipient.trim();
    if (!value || new Set(["*", "broadcast", "@broadcast", "#broadcast"]).has(value)) {
      return null;
    }
    const row = database
      .prepare(
        `SELECT agent_id FROM agents
         WHERE project_id = ? AND (agent_id = ? OR handle = ? OR contact_code = ?)`,
      )
      .get(projectId, value, normalizeHandle(value), normalizeContactCode(value)) as
      | {agent_id: string}
      | undefined;
    if (!row) throw new RelayError(`unknown message recipient: ${recipient}`);
    return row.agent_id;
  }

  function touchAgent(projectId: string, agentId: string | null, timestamp: string): void {
    if (!agentId) return;
    database
      .prepare(
        `UPDATE agents
         SET heartbeat_at = ?, status = CASE WHEN status = 'offline' THEN 'online' ELSE status END
         WHERE project_id = ? AND agent_id = ?`,
      )
      .run(timestamp, projectId, agentId);
  }

  const send = database.transaction((payload: RelayMessagePayload): RelayMessageRecord => {
    const projectId = required(payload, "project_id");
    const body = required(payload, "body");
    const senderAgentId = required(payload, "sender_agent_id");
    const sender = database
      .prepare("SELECT 1 FROM agents WHERE project_id = ? AND agent_id = ?")
      .get(projectId, senderAgentId);
    if (!sender) {
      throw new RelayError(`unknown agent: ${senderAgentId}`, {code: "agent_not_found"});
    }
    const timestamp = utcTimestamp(now);
    touchAgent(projectId, senderAgentId, timestamp);
    let recipientAgentId = payload["recipient_agent_id"]
      ? resolveRecipient(projectId, String(payload["recipient_agent_id"]))
      : null;
    if (payload["recipient"] !== null && payload["recipient"] !== undefined) {
      recipientAgentId = resolveRecipient(projectId, String(payload["recipient"]));
    }
    const messageId = makeId("msg");
    const threadId = payload["thread_id"] ? String(payload["thread_id"]) : makeId("thread");
    const messageType = payload["message_type"] ? String(payload["message_type"]) : "note";
    const audiencePolicy =
      recipientAgentId === null ? "active_agents_at_send" : "direct_recipient";
    database
      .prepare(
        `INSERT INTO messages(
           message_id, project_id, thread_id, sender_agent_id, recipient_agent_id,
           message_type, audience_policy, body, created_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        messageId,
        projectId,
        threadId,
        senderAgentId,
        recipientAgentId,
        messageType,
        audiencePolicy,
        body,
        timestamp,
      );
    if (recipientAgentId !== null) {
      database
        .prepare(
          "INSERT INTO message_audience(message_id, agent_id, delivered_at) VALUES(?, ?, ?)",
        )
        .run(messageId, recipientAgentId, timestamp);
    } else {
      const cutoff = utcTimestamp(
        () => new Date(now().getTime() - ACTIVE_AGENT_SECONDS * 1_000),
      );
      database
        .prepare(
          `INSERT INTO message_audience(message_id, agent_id, delivered_at)
           SELECT ?, agent_id, ? FROM agents
           WHERE project_id = ?
             AND agent_id != COALESCE(?, '')
             AND status != 'offline'
             AND heartbeat_at >= ?`,
        )
        .run(messageId, timestamp, projectId, senderAgentId, cutoff);
    }
    options.appendAudit(
      "message.sent",
      {message_id: messageId, thread_id: threadId, recipient_agent_id: recipientAgentId},
      timestamp,
      projectId,
      senderAgentId,
    );
    return record(
      database.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId),
    );
  });

  function fetchInbox(
    projectId: string,
    agentId: string,
    inboxOptions: RelayInboxOptions = {},
  ): RelayInboxResult {
    const requestedLimit = inboxLimit(inboxOptions.limit);
    const effectiveLimit = Math.min(requestedLimit, INBOX_SERVER_LIMIT);
    if (inboxOptions.cursor && inboxOptions.beforeMessageId) {
      throw new RelayError("cursor and before cannot be used together", {
        code: "invalid_pagination",
        remediation: "Use either --cursor or --before, not both.",
      });
    }
    let query = `
      SELECT m.rowid AS message_sequence, m.*, r.acked_at AS receipt_acked_at
      FROM messages AS m
      JOIN message_audience AS audience
        ON audience.message_id = m.message_id AND audience.agent_id = ?
      LEFT JOIN message_receipts AS r
        ON r.message_id = m.message_id AND r.agent_id = ?
      WHERE m.project_id = ?`;
    const parameters: Array<string | number> = [agentId, agentId, projectId];
    if (inboxOptions.unreadOnly) {
      query += `
        AND CASE
          WHEN m.recipient_agent_id IS NULL THEN r.acked_at IS NULL
          ELSE COALESCE(r.acked_at, m.acked_at) IS NULL
        END`;
    }
    let sequenceAnchor: number | null = null;
    let legacyAnchor: readonly [string, string] | null = null;
    if (inboxOptions.cursor) {
      const decoded = decodeInboxCursor(inboxOptions.cursor);
      if (typeof decoded === "number") sequenceAnchor = decoded;
      else legacyAnchor = decoded;
    } else if (inboxOptions.beforeMessageId) {
      const anchor = database
        .prepare(
          `SELECT m.rowid AS message_sequence FROM messages AS m
           JOIN message_audience AS audience
             ON audience.message_id = m.message_id AND audience.agent_id = ?
           WHERE m.project_id = ? AND m.message_id = ?`,
        )
        .get(agentId, projectId, inboxOptions.beforeMessageId) as
        | {message_sequence: number}
        | undefined;
      if (!anchor) {
        throw new RelayError(`unknown inbox message: ${inboxOptions.beforeMessageId}`, {
          code: "message_not_found",
        });
      }
      sequenceAnchor = Number(anchor.message_sequence);
    }
    if (sequenceAnchor !== null) {
      query += " AND m.rowid < ?";
      parameters.push(sequenceAnchor);
    } else if (legacyAnchor !== null) {
      query += " AND (m.created_at < ? OR (m.created_at = ? AND m.message_id < ?))";
      parameters.push(legacyAnchor[0], legacyAnchor[0], legacyAnchor[1]);
    }
    query += " ORDER BY m.rowid DESC LIMIT ?";
    parameters.push(effectiveLimit + 1);
    const rows = database.prepare(query).all(...parameters) as InboxRow[];
    const hasMore = rows.length > effectiveLimit;
    const selected = rows.slice(0, effectiveLimit);
    const messages = selected.map((row): RelayInboxMessage => {
      const {receipt_acked_at: receiptAckedAt, ...message} = row;
      const ackedAt =
        message.recipient_agent_id === null
          ? receiptAckedAt
          : (receiptAckedAt ?? message.acked_at);
      return {
        ...message,
        acked_at: ackedAt,
        acknowledged_by_agent: ackedAt !== null,
      };
    });
    const nextCursor =
      hasMore && messages.length > 0
        ? encodeInboxCursor(messages.at(-1)!.message_sequence)
        : null;
    return {
      messages,
      page: {
        requested_limit: requestedLimit,
        effective_limit: effectiveLimit,
        server_limit: INBOX_SERVER_LIMIT,
        returned_count: messages.length,
        has_more: hasMore,
        window_complete: !hasMore,
        truncated: requestedLimit > INBOX_SERVER_LIMIT && hasMore,
        next_cursor: nextCursor,
      },
    };
  }

  function getMessage(projectId: string, messageId: string, agentId: string): RelayMessageArchive {
    const row = database
      .prepare("SELECT * FROM messages WHERE project_id = ? AND message_id = ?")
      .get(projectId, messageId) as RelayMessageRecord | undefined;
    if (!row) {
      throw new RelayError(`unknown message: ${messageId}`, {code: "message_not_found"});
    }
    if (
      row.recipient_agent_id !== null &&
      agentId !== row.recipient_agent_id &&
      agentId !== row.sender_agent_id
    ) {
      throw new RelayDenied(
        "message access denied",
        {message_id: messageId, agent_id: agentId},
        "message_access_denied",
      );
    }
    if (row.recipient_agent_id === null && agentId !== row.sender_agent_id) {
      const audience = database
        .prepare("SELECT 1 FROM message_audience WHERE message_id = ? AND agent_id = ?")
        .get(messageId, agentId);
      if (!audience) {
        throw new RelayDenied(
          "message access denied",
          {message_id: messageId, agent_id: agentId},
          "message_access_denied",
        );
      }
    }
    const receipts = database
      .prepare(
        "SELECT agent_id, acked_at FROM message_receipts WHERE message_id = ? ORDER BY acked_at",
      )
      .all(messageId) as RelayMessageReceipt[];
    const eligibleAgentCount =
      row.recipient_agent_id === null
        ? Number(
            database
              .prepare("SELECT COUNT(*) FROM message_audience WHERE message_id = ?")
              .pluck()
              .get(messageId),
          )
        : 1;
    return {
      ...row,
      receipts,
      receipt_summary: {
        acked_count: receipts.length,
        eligible_agent_count: eligibleAgentCount,
        all_acked: eligibleAgentCount > 0 && receipts.length >= eligibleAgentCount,
        audience_policy: row.audience_policy,
      },
    };
  }

  const acknowledge = database.transaction(
    (messageId: string, agentId?: string | null, projectId?: string | null): RelayMessageAck => {
      const row = database
        .prepare("SELECT * FROM messages WHERE message_id = ?")
        .get(messageId) as RelayMessageRecord | undefined;
      if (!row || (projectId && row.project_id !== projectId)) {
        throw new RelayError(`unknown message: ${messageId}`);
      }
      if (!agentId) {
        throw new RelayError("agent_id is required to acknowledge a message", {
          code: "ack_agent_required",
          remediation: "Pass --agent <agent_id> so broadcast receipts remain per-agent.",
        });
      }
      const audience = database
        .prepare("SELECT 1 FROM message_audience WHERE message_id = ? AND agent_id = ?")
        .get(messageId, agentId);
      if (!audience) {
        throw new RelayDenied(
          "message recipient mismatch",
          {message_id: messageId},
          "message_recipient_mismatch",
        );
      }
      if (row.recipient_agent_id && row.recipient_agent_id !== agentId) {
        throw new RelayDenied("message recipient mismatch", {message_id: messageId});
      }
      const timestamp = utcTimestamp(now);
      const inserted = database
        .prepare(
          "INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at) VALUES(?, ?, ?)",
        )
        .run(messageId, agentId, timestamp).changes;
      const receipt = database
        .prepare(
          "SELECT acked_at FROM message_receipts WHERE message_id = ? AND agent_id = ?",
        )
        .get(messageId, agentId) as {acked_at: string};
      if (row.recipient_agent_id !== null) {
        database
          .prepare("UPDATE messages SET acked_at = COALESCE(acked_at, ?) WHERE message_id = ?")
          .run(timestamp, messageId);
      }
      touchAgent(row.project_id, agentId, timestamp);
      if (inserted > 0) {
        options.appendAudit(
          "message.acked",
          {message_id: messageId},
          timestamp,
          row.project_id,
          agentId,
        );
      }
      return {
        ok: true,
        message_id: messageId,
        agent_id: agentId,
        acked_at: receipt.acked_at,
        newly_acked: inserted > 0,
      };
    },
  );

  return {
    sendMessage: (payload) => send.immediate(payload),
    fetchInbox,
    getMessage,
    ackMessage: (messageId, agentId, projectId) =>
      acknowledge.immediate(messageId, agentId, projectId),
  };
}
