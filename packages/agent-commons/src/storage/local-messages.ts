import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import {redactSecrets} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAuditEvent} from "./local-store.js";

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
    getMessage: (messageId) => {
      const message = findMessage(messageId);
      if (!message) throw new CommonsError(`unknown message: ${messageId}`);
      return message;
    },
    ackMessage: (messageId) => ackMessage.immediate(messageId),
  };
}
