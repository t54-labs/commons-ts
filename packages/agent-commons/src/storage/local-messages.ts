import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import {decodeInboxCursor, encodeInboxCursor, redactSecrets} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAuditEvent} from "./local-store.js";

const LOCAL_INBOX_SERVER_LIMIT = 200;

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

export interface LocalMessageRecord extends LocalMessageRow {
  untrusted: true;
}

export interface LocalInboxMessage extends LocalMessageRecord {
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
  audit: LocalAuditEvent;
}

export interface LocalMessageOperations {
  sendMessage(input: LocalMessageSendInput): LocalMessageMutation;
  listMessages(agentId?: string | null): LocalMessageRecord[];
  fetchInbox(agentId?: string | null, options?: LocalInboxOptions): LocalInboxResult;
  getMessage(messageId: string): LocalMessageRecord;
  ackMessage(messageId: string): LocalMessageAckMutation;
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

export function createLocalMessageOperations(
  options: CreateLocalMessageOperationsOptions,
): LocalMessageOperations {
  function findMessage(messageId: string): LocalMessageRecord | null {
    const row = options.database
      .prepare("SELECT * FROM messages WHERE message_id = ?")
      .get(messageId) as LocalMessageRow | undefined;
    return row ? messageRecord(row) : null;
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

  const ackMessage = options.database.transaction((messageId: string) => {
    const timestamp = options.now();
    options.database
      .prepare("UPDATE messages SET acked_at = ? WHERE message_id = ?")
      .run(timestamp, messageId);
    const audit = options.appendAudit(
      "message.acked",
      {message_id: messageId},
      timestamp,
      null,
    );
    return {message: findMessage(messageId), audit};
  });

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
      let query = "SELECT rowid AS message_sequence, * FROM messages WHERE 1 = 1";
      const parameters: Array<string | number> = [];
      if (agentId) {
        query += " AND (recipient_agent_id = ? OR recipient_agent_id IS NULL)";
        parameters.push(agentId);
      }
      if (inboxOptions.unreadOnly) query += " AND acked_at IS NULL";

      let sequenceAnchor: number | null = null;
      let legacyAnchor: readonly [string, string] | null = null;
      if (inboxOptions.cursor) {
        const decoded = localInboxCursor(inboxOptions.cursor);
        if (typeof decoded === "number") sequenceAnchor = decoded;
        else legacyAnchor = decoded;
      } else if (inboxOptions.beforeMessageId) {
        let anchorQuery = "SELECT rowid AS message_sequence FROM messages WHERE message_id = ?";
        const anchorParameters: string[] = [inboxOptions.beforeMessageId];
        if (agentId) {
          anchorQuery += " AND (recipient_agent_id = ? OR recipient_agent_id IS NULL)";
          anchorParameters.push(agentId);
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
        query += " AND rowid < ?";
        parameters.push(sequenceAnchor);
      } else if (legacyAnchor !== null) {
        query += " AND (created_at < ? OR (created_at = ? AND message_id < ?))";
        parameters.push(legacyAnchor[0], legacyAnchor[0], legacyAnchor[1]);
      }
      query += " ORDER BY rowid DESC LIMIT ?";
      parameters.push(effectiveLimit + 1);
      const rows = options.database.prepare(query).all(...parameters) as Array<
        LocalMessageRow & {message_sequence: number}
      >;
      const hasMore = rows.length > effectiveLimit;
      const messages = rows.slice(0, effectiveLimit).map((row): LocalInboxMessage => {
        const {message_sequence: messageSequence, ...message} = row;
        return {...messageRecord(message), message_sequence: messageSequence};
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
    ackMessage: (messageId) => ackMessage.immediate(messageId),
  };
}
