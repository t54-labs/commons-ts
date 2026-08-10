import type Database from "better-sqlite3";
import {CommonsError, PolicyDenied} from "../contracts/index.js";
import {decodeInboxCursor, encodeInboxCursor, redactSecrets} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAuditEvent} from "./local-store.js";
import type {MigrationStatementRunner} from "./migration-runner.js";

const LOCAL_INBOX_SERVER_LIMIT = 200;
const LOCAL_MESSAGE_RECONCILIATION_MARKER = "local_message_extensions_backfill_v1";

interface LocalMessageRow {
  message_id: string;
  thread_id: string;
  task_id: string | null;
  sender_agent_id: string | null;
  recipient_agent_id: string | null;
  message_type: string;
  body: string;
  visibility: string;
  acked_at: string | null;
  created_at: string;
}

interface LocalInboxRow extends LocalMessageRow {
  audience_policy: LocalAudiencePolicy;
  message_sequence: number;
  receipt_acked_at: string | null;
}

interface LocalAgentActivityRow {
  agent_id: string;
  heartbeat_at: string;
  stale_after_seconds: number;
  status: string;
}

interface LocalMessagePolicyRow {
  audience_policy: LocalAudiencePolicy;
}

export type LocalAudiencePolicy =
  | "active_agents_at_send"
  | "direct_recipient"
  | "legacy_registered_at_send";

export interface LocalMessageRecord extends LocalMessageRow {
  untrusted: true;
}

export interface LocalInboxMessage extends LocalMessageRecord {
  acknowledged_by_agent: boolean;
  audience_policy: LocalAudiencePolicy;
  message_sequence: number;
}

export interface LocalInboxOptions {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string | null;
  beforeMessageId?: string | null;
}

export interface LocalInboxPage {
  requested_limit: number;
  effective_limit: number;
  server_limit: number;
  returned_count: number;
  has_more: boolean;
  window_complete: boolean;
  truncated: boolean;
  next_cursor: string | null;
}

export interface LocalInboxResult {
  messages: LocalInboxMessage[];
  page: LocalInboxPage;
}

export interface LocalMessageReceipt {
  agent_id: string;
  acked_at: string;
}

export interface LocalMessageArchive extends LocalMessageRecord {
  audience_policy: LocalAudiencePolicy;
  receipts: LocalMessageReceipt[];
  receipt_summary: {
    acked_count: number;
    eligible_agent_count: number;
    all_acked: boolean;
    audience_policy: LocalAudiencePolicy;
  };
}

export interface LocalMessageSendInput {
  body: string;
  senderAgentId?: string | null;
  recipientAgentId?: string | null;
  taskId?: string | null;
  threadId?: string | null;
  messageType?: string;
}

export interface LocalMessageMutation {
  message: LocalMessageRecord;
  audit: LocalAuditEvent;
  redacted: boolean;
}

export interface LocalMessageAckMutation {
  message: LocalMessageRecord | null;
  audits: LocalAuditEvent[];
  receipt: LocalMessageReceipt | null;
  newly_acked: boolean;
  legacy_global: boolean;
}

export interface LocalMessageOperations {
  sendMessage(input: LocalMessageSendInput): LocalMessageMutation;
  listMessages(agentId?: string | null): LocalMessageRecord[];
  fetchInbox(agentId?: string | null, options?: LocalInboxOptions): LocalInboxResult;
  getMessage(messageId: string): LocalMessageRecord;
  getMessageArchive(messageId: string): LocalMessageArchive;
  ackMessage(messageId: string, agentId?: string | null): LocalMessageAckMutation;
}

export interface CreateLocalMessageOperationsOptions {
  database: Database.Database;
  now(): string;
  makeId(prefix: CommonsIdPrefix): string;
  appendAudit(
    eventType: string,
    payload: Record<string, unknown>,
    createdAt: string,
    actorAgentId: string | null,
    taskId?: string | null,
    resourceId?: string | null,
  ): LocalAuditEvent;
}

function messageRecord(value: unknown): LocalMessageRecord {
  return {...(value as LocalMessageRow), untrusted: true};
}

function messageSubject(body: string): string {
  return Array.from(body).slice(0, 80).join("");
}

function inboxLimit(value: number | undefined): number {
  if (value === undefined) return 50;
  if (!Number.isFinite(value)) {
    throw new CommonsError("invalid inbox limit", {code: "invalid_limit"});
  }
  return Math.max(1, Math.trunc(value));
}

function localInboxCursor(cursor: string): number | readonly [string, string] {
  const value = decodeInboxCursor(cursor);
  if (value === null) {
    throw new CommonsError("invalid inbox cursor", {
      code: "invalid_cursor",
      remediation: "Use the next_cursor returned by the previous inbox response.",
    });
  }
  return value;
}

const LOCAL_MESSAGE_RECONCILIATION_SQL = `
    INSERT OR IGNORE INTO message_policies(message_id, audience_policy, captured_at)
    SELECT
      message_id,
      CASE
        WHEN recipient_agent_id IS NULL THEN 'legacy_registered_at_send'
        ELSE 'direct_recipient'
      END,
      created_at
    FROM messages;

    INSERT OR IGNORE INTO message_audience(message_id, agent_id, delivered_at)
    SELECT message_id, recipient_agent_id, created_at
    FROM messages
    WHERE recipient_agent_id IS NOT NULL;

    INSERT OR IGNORE INTO message_audience(message_id, agent_id, delivered_at)
    SELECT messages.message_id, agents.agent_id, messages.created_at
    FROM messages
    JOIN message_policies AS policies
      ON policies.message_id = messages.message_id
     AND policies.audience_policy = 'legacy_registered_at_send'
    JOIN agents
      ON agents.registered_at <= messages.created_at
     AND agents.agent_id != COALESCE(messages.sender_agent_id, '')
    WHERE messages.recipient_agent_id IS NULL;

    INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at)
    SELECT message_id, recipient_agent_id, acked_at
    FROM messages
    WHERE recipient_agent_id IS NOT NULL AND acked_at IS NOT NULL;

    INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at)
    SELECT messages.message_id, audience.agent_id, messages.acked_at
    FROM messages
    JOIN message_audience AS audience ON audience.message_id = messages.message_id
    WHERE messages.recipient_agent_id IS NULL AND messages.acked_at IS NOT NULL;

    INSERT OR REPLACE INTO schema_meta(key, value)
    VALUES('${LOCAL_MESSAGE_RECONCILIATION_MARKER}', 'complete');
  `;

export function reconcileLocalMessageExtensions(
  database: Database.Database,
  migration?: MigrationStatementRunner,
  options: {force?: boolean} = {},
): void {
  const completed = database
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .pluck()
    .get(LOCAL_MESSAGE_RECONCILIATION_MARKER);
  if (completed === "complete" && options.force !== true) return;
  if (migration) {
    migration.execScript("message-extension-reconciliation", LOCAL_MESSAGE_RECONCILIATION_SQL);
  } else {
    database.exec(LOCAL_MESSAGE_RECONCILIATION_SQL);
  }
}

function activeAudience(
  database: Database.Database,
  timestamp: string,
  senderAgentId: string | null,
): LocalAgentActivityRow[] {
  const nowMilliseconds = Date.parse(timestamp);
  if (!Number.isFinite(nowMilliseconds)) {
    throw new CommonsError("message clock returned an invalid timestamp", {
      code: "invalid_clock",
      details: {timestamp},
    });
  }
  const agents = database
    .prepare("SELECT agent_id, heartbeat_at, stale_after_seconds, status FROM agents")
    .all() as LocalAgentActivityRow[];
  return agents.filter((agent) => {
    if (agent.agent_id === senderAgentId || agent.status === "offline") return false;
    const heartbeatMilliseconds = Date.parse(agent.heartbeat_at);
    if (!Number.isFinite(heartbeatMilliseconds)) return false;
    const staleAfterSeconds = Number(agent.stale_after_seconds);
    if (!Number.isFinite(staleAfterSeconds) || staleAfterSeconds < 0) return false;
    const ageMilliseconds = Math.max(0, nowMilliseconds - heartbeatMilliseconds);
    return ageMilliseconds <= staleAfterSeconds * 1_000;
  });
}

export function createLocalMessageOperations(
  options: CreateLocalMessageOperationsOptions,
): LocalMessageOperations {
  function findMessage(messageId: string): LocalMessageRecord | null {
    const row = options.database
      .prepare("SELECT * FROM messages WHERE message_id = ?")
      .get(messageId) as LocalMessageRow | undefined;
    return row ? messageRecord(row) : null;
  }

  function messageArchive(messageId: string): LocalMessageArchive {
    const message = findMessage(messageId);
    if (!message) {
      throw new CommonsError(`unknown message: ${messageId}`, {code: "message_not_found"});
    }
    const policy = options.database
      .prepare("SELECT audience_policy FROM message_policies WHERE message_id = ?")
      .get(messageId) as LocalMessagePolicyRow | undefined;
    if (!policy) {
      throw new CommonsError(`message policy is missing: ${messageId}`, {
        code: "incompatible_database_schema",
      });
    }
    const receipts = options.database
      .prepare(
        "SELECT agent_id, acked_at FROM message_receipts WHERE message_id = ? ORDER BY acked_at, agent_id",
      )
      .all(messageId) as LocalMessageReceipt[];
    const eligibleAgentCount = Number(
      options.database
        .prepare("SELECT COUNT(*) FROM message_audience WHERE message_id = ?")
        .pluck()
        .get(messageId),
    );
    return {
      ...message,
      audience_policy: policy.audience_policy,
      receipts,
      receipt_summary: {
        acked_count: receipts.length,
        eligible_agent_count: eligibleAgentCount,
        all_acked: eligibleAgentCount > 0 && receipts.length >= eligibleAgentCount,
        audience_policy: policy.audience_policy,
      },
    };
  }

  const sendMessage = options.database.transaction((input: LocalMessageSendInput) => {
    const timestamp = options.now();
    const messageId = options.makeId("msg");
    const redaction = redactSecrets(input.body);
    const senderAgentId = input.senderAgentId ?? null;
    const recipientAgentId = input.recipientAgentId ?? null;
    const taskId = input.taskId ?? null;
    const messageType = input.messageType ?? "note";
    const threadId = input.threadId || options.makeId("thread");
    if (!input.threadId) {
      options.database
        .prepare(
          "INSERT INTO message_threads(thread_id, task_id, subject, created_at) VALUES(?, ?, ?, ?)",
        )
        .run(threadId, taskId, messageSubject(redaction.value), timestamp);
    }
    options.database
      .prepare(
        `INSERT INTO messages(
          message_id, thread_id, task_id, sender_agent_id, recipient_agent_id,
          message_type, body, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        messageId,
        threadId,
        taskId,
        senderAgentId,
        recipientAgentId,
        messageType,
        redaction.value,
        timestamp,
      );
    if (recipientAgentId === null) {
      options.database
        .prepare(
          `UPDATE message_policies
           SET audience_policy = 'active_agents_at_send', captured_at = ?
           WHERE message_id = ?`,
        )
        .run(timestamp, messageId);
      options.database.prepare("DELETE FROM message_audience WHERE message_id = ?").run(messageId);
      const insertAudience = options.database.prepare(
        "INSERT INTO message_audience(message_id, agent_id, delivered_at) VALUES(?, ?, ?)",
      );
      for (const agent of activeAudience(options.database, timestamp, senderAgentId)) {
        insertAudience.run(messageId, agent.agent_id, timestamp);
      }
    }
    const audit = options.appendAudit(
      "message.sent",
      {
        message_id: messageId,
        thread_id: threadId,
        recipient: recipientAgentId,
        redacted: redaction.redacted,
      },
      timestamp,
      senderAgentId,
      taskId,
    );
    const message = findMessage(messageId);
    if (!message) throw new CommonsError(`message insert was not persisted: ${messageId}`);
    return {message, audit, redacted: redaction.redacted};
  });

  const acknowledgeMessage = options.database.transaction(
    (messageId: string, agentId: string | null): LocalMessageAckMutation => {
      const timestamp = options.now();
      const message = findMessage(messageId);
      if (agentId === null) {
        options.database
          .prepare("UPDATE messages SET acked_at = ? WHERE message_id = ?")
          .run(timestamp, messageId);
        const audit = options.appendAudit(
          "message.acked",
          {message_id: messageId},
          timestamp,
          null,
        );
        return {
          message: findMessage(messageId),
          audits: [audit],
          receipt: null,
          newly_acked: message?.acked_at === null,
          legacy_global: true,
        };
      }
      if (!message) {
        throw new CommonsError(`unknown message: ${messageId}`, {code: "message_not_found"});
      }
      const inAudience = options.database
        .prepare("SELECT 1 FROM message_audience WHERE message_id = ? AND agent_id = ?")
        .pluck()
        .get(messageId, agentId);
      if (!inAudience) {
        throw new PolicyDenied(
          "message recipient mismatch",
          {message_id: messageId, agent_id: agentId},
          "message_recipient_mismatch",
        );
      }
      const inserted = options.database
        .prepare(
          "INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at) VALUES(?, ?, ?)",
        )
        .run(messageId, agentId, timestamp).changes;
      const receipt = options.database
        .prepare(
          "SELECT agent_id, acked_at FROM message_receipts WHERE message_id = ? AND agent_id = ?",
        )
        .get(messageId, agentId) as LocalMessageReceipt;
      const eligibleAgentCount = Number(
        options.database
          .prepare("SELECT COUNT(*) FROM message_audience WHERE message_id = ?")
          .pluck()
          .get(messageId),
      );
      const ackedCount = Number(
        options.database
          .prepare("SELECT COUNT(*) FROM message_receipts WHERE message_id = ?")
          .pluck()
          .get(messageId),
      );
      if (message.recipient_agent_id !== null || (eligibleAgentCount > 0 && ackedCount >= eligibleAgentCount)) {
        options.database
          .prepare("UPDATE messages SET acked_at = COALESCE(acked_at, ?) WHERE message_id = ?")
          .run(receipt.acked_at, messageId);
      }
      const audits =
        inserted > 0
          ? [
              options.appendAudit(
                "message.acked",
                {message_id: messageId, agent_id: agentId},
                timestamp,
                agentId,
              ),
            ]
          : [];
      return {
        message: findMessage(messageId),
        audits,
        receipt,
        newly_acked: inserted > 0,
        legacy_global: false,
      };
    },
  );

  return {
    sendMessage: (input) => sendMessage.immediate(input),
    listMessages: (agentId = null) => {
      const rows = agentId
        ? options.database
            .prepare(
              `SELECT * FROM messages
               WHERE recipient_agent_id = ? OR recipient_agent_id IS NULL
               ORDER BY created_at DESC`,
            )
            .all(agentId)
        : options.database.prepare("SELECT * FROM messages ORDER BY created_at DESC").all();
      return rows.map(messageRecord);
    },
    fetchInbox: (agentId = null, inboxOptions = {}) => {
      if (inboxOptions.cursor && inboxOptions.beforeMessageId) {
        throw new CommonsError("cursor and before cannot be used together", {
          code: "invalid_pagination",
          remediation: "Use either --cursor or --before, not both.",
        });
      }
      const requestedLimit = inboxLimit(inboxOptions.limit);
      const effectiveLimit = Math.min(requestedLimit, LOCAL_INBOX_SERVER_LIMIT);
      let query: string;
      const parameters: Array<string | number> = [];
      if (agentId) {
        query = `
          SELECT
            messages.rowid AS message_sequence,
            messages.*,
            policies.audience_policy,
            receipts.acked_at AS receipt_acked_at
          FROM messages
          JOIN message_policies AS policies ON policies.message_id = messages.message_id
          JOIN message_audience AS audience
            ON audience.message_id = messages.message_id AND audience.agent_id = ?
          LEFT JOIN message_receipts AS receipts
            ON receipts.message_id = messages.message_id AND receipts.agent_id = ?
          WHERE 1 = 1`;
        parameters.push(agentId, agentId);
        if (inboxOptions.unreadOnly) query += " AND receipts.acked_at IS NULL";
      } else {
        query = `
          SELECT
            messages.rowid AS message_sequence,
            messages.*,
            policies.audience_policy,
            messages.acked_at AS receipt_acked_at
          FROM messages
          JOIN message_policies AS policies ON policies.message_id = messages.message_id
          WHERE 1 = 1`;
        if (inboxOptions.unreadOnly) query += " AND messages.acked_at IS NULL";
      }

      let sequenceAnchor: number | null = null;
      let legacyAnchor: readonly [string, string] | null = null;
      if (inboxOptions.cursor) {
        const decoded = localInboxCursor(inboxOptions.cursor);
        if (typeof decoded === "number") sequenceAnchor = decoded;
        else legacyAnchor = decoded;
      } else if (inboxOptions.beforeMessageId) {
        let anchorQuery: string;
        let anchorParameters: string[];
        if (agentId) {
          anchorQuery = `
            SELECT messages.rowid AS message_sequence
            FROM messages
            JOIN message_audience AS audience
              ON audience.message_id = messages.message_id AND audience.agent_id = ?
            WHERE messages.message_id = ?`;
          anchorParameters = [agentId, inboxOptions.beforeMessageId];
        } else {
          anchorQuery =
            "SELECT messages.rowid AS message_sequence FROM messages WHERE messages.message_id = ?";
          anchorParameters = [inboxOptions.beforeMessageId];
        }
        const anchor = options.database.prepare(anchorQuery).get(...anchorParameters) as
          | {message_sequence: number}
          | undefined;
        if (!anchor) {
          throw new CommonsError(`unknown inbox message: ${inboxOptions.beforeMessageId}`, {
            code: "message_not_found",
          });
        }
        sequenceAnchor = Number(anchor.message_sequence);
      }
      if (sequenceAnchor !== null) {
        query += " AND messages.rowid < ?";
        parameters.push(sequenceAnchor);
      } else if (legacyAnchor !== null) {
        query +=
          " AND (messages.created_at < ? OR (messages.created_at = ? AND messages.message_id < ?))";
        parameters.push(legacyAnchor[0], legacyAnchor[0], legacyAnchor[1]);
      }
      query += " ORDER BY messages.rowid DESC LIMIT ?";
      parameters.push(effectiveLimit + 1);
      const rows = options.database.prepare(query).all(...parameters) as LocalInboxRow[];
      const hasMore = rows.length > effectiveLimit;
      const messages = rows.slice(0, effectiveLimit).map((row): LocalInboxMessage => {
        const {
          audience_policy: audiencePolicy,
          message_sequence: messageSequence,
          receipt_acked_at: receiptAckedAt,
          ...message
        } = row;
        const ackedAt = agentId ? receiptAckedAt : message.acked_at;
        return {
          ...messageRecord({...message, acked_at: ackedAt}),
          acknowledged_by_agent: ackedAt !== null,
          audience_policy: audiencePolicy,
          message_sequence: messageSequence,
        };
      });
      return {
        messages,
        page: {
          requested_limit: requestedLimit,
          effective_limit: effectiveLimit,
          server_limit: LOCAL_INBOX_SERVER_LIMIT,
          returned_count: messages.length,
          has_more: hasMore,
          window_complete: !hasMore,
          truncated: requestedLimit > LOCAL_INBOX_SERVER_LIMIT && hasMore,
          next_cursor:
            hasMore && messages.length > 0
              ? encodeInboxCursor(messages.at(-1)!.message_sequence)
              : null,
        },
      };
    },
    getMessage: (messageId) => {
      const message = findMessage(messageId);
      if (!message) throw new CommonsError(`unknown message: ${messageId}`);
      return message;
    },
    getMessageArchive: (messageId) => {
      return messageArchive(messageId);
    },
    ackMessage: (messageId, agentId = null) => acknowledgeMessage.immediate(messageId, agentId),
  };
}
