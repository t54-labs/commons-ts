import {RemoteClientError} from "../contracts/index.js";
import type {
  RelayInboxMessage,
  RelayMessageAck,
  RelayMessageArchive,
  RelayMessageRecord,
} from "../contracts/index.js";
import type {RemoteInboxOptions, RemoteInboxResult} from "./relay-client-types.js";
import type {RelayMethodContext} from "./relay-method-context.js";
import {isRecord} from "./relay-response.js";

export interface RelayMessageMethods {
  sendMessage(
    payload: Record<string, unknown>,
    project?: string,
  ): Promise<RelayMessageRecord>;
  inbox(
    agentId: string,
    options?: RemoteInboxOptions,
    project?: string,
  ): Promise<RemoteInboxResult>;
  getMessage(messageId: string, agentId: string, project?: string): Promise<RelayMessageArchive>;
  ackMessage(messageId: string, agentId: string, project?: string): Promise<RelayMessageAck>;
}

async function sendMessage(
  context: RelayMethodContext,
  payload: Record<string, unknown>,
  project?: string,
): Promise<RelayMessageRecord> {
  const response = await context.request({
    method: "POST",
    path: "/v1/messages",
    project: context.resolveProject(project),
    payload,
    retry: false,
  });
  if (!isRecord(response)) {
    throw new RemoteClientError("relay message response must be an object", {
      code: "relay_invalid_response",
    });
  }
  return response as unknown as RelayMessageRecord;
}

function pageMessages(
  response: unknown,
  requestedLimit: number,
): {messages: unknown[]; page: Record<string, unknown>} {
  if (Array.isArray(response)) {
    const count = response.length;
    return {
      messages: response,
      page: {
        server_limit: count,
        has_more: null,
        window_complete: count === 0,
        truncated: requestedLimit > count && count >= 200 ? true : null,
        completeness: count === 0 ? "complete_empty" : "unknown_legacy",
        legacy_response: true,
        next_cursor: null,
      },
    };
  }
  if (isRecord(response) && Array.isArray(response["messages"])) {
    return {
      messages: response["messages"],
      page: isRecord(response["page"])
        ? {...response["page"]}
        : {server_limit: 200, has_more: false, window_complete: true, next_cursor: null},
    };
  }
  throw new RemoteClientError("relay inbox response has an invalid envelope", {
    code: "relay_invalid_response",
  });
}

function inboxResult(
  messages: RelayInboxMessage[],
  requestedLimit: number,
  pagesFetched: number,
  page: Record<string, unknown>,
  nextCursor: string | null,
): RemoteInboxResult {
  const legacyUnknown = page["completeness"] === "unknown_legacy";
  const hasMore = typeof page["has_more"] === "boolean" ? page["has_more"] : null;
  const serverLimit = Number(page["server_limit"] ?? 200);
  return {
    messages,
    page: {
      requested_limit: requestedLimit,
      returned_count: messages.length,
      server_limit: Number.isSafeInteger(serverLimit) ? serverLimit : 200,
      pages_fetched: pagesFetched,
      has_more: hasMore,
      window_complete: legacyUnknown ? false : !Boolean(hasMore),
      truncated: legacyUnknown ? Boolean(page["truncated"]) : Boolean(hasMore),
      next_cursor: nextCursor,
      completeness:
        typeof page["completeness"] === "string"
          ? page["completeness"]
          : hasMore
            ? "partial"
            : "complete",
      legacy_response: Boolean(page["legacy_response"]),
    },
  };
}

async function inbox(
  context: RelayMethodContext,
  agentId: string,
  options: RemoteInboxOptions = {},
  project?: string,
): Promise<RemoteInboxResult> {
  const rawLimit = options.limit ?? 50;
  if (!Number.isFinite(rawLimit)) {
    throw new RemoteClientError("inbox limit must be a finite number", {code: "invalid_limit"});
  }
  const requestedLimit = Math.max(1, Math.trunc(rawLimit));
  const messages: RelayInboxMessage[] = [];
  let nextCursor = options.cursor ?? null;
  let before = options.beforeMessageId ?? null;
  let pagesFetched = 0;
  let lastPage: Record<string, unknown> = {
    server_limit: 200,
    has_more: false,
    window_complete: true,
    next_cursor: null,
  };
  while (messages.length < requestedLimit) {
    const response = await context.request({
      method: "GET",
      path: "/v1/inbox",
      project: context.resolveProject(project),
      query: {
        agent_id: agentId,
        unread_only: String(options.unreadOnly ?? false),
        limit: requestedLimit - messages.length,
        cursor: nextCursor,
        before,
        envelope: "true",
      },
    });
    pagesFetched += 1;
    const decoded = pageMessages(response, requestedLimit);
    lastPage = decoded.page;
    const selected = decoded.messages.slice(0, requestedLimit - messages.length);
    if (selected.some((item) => !isRecord(item))) {
      throw new RemoteClientError("relay inbox messages must be objects", {
        code: "relay_invalid_response",
      });
    }
    messages.push(...(selected as RelayInboxMessage[]));
    nextCursor =
      typeof lastPage["next_cursor"] === "string" && lastPage["next_cursor"]
        ? lastPage["next_cursor"]
        : null;
    before = null;
    if (!lastPage["has_more"] || !nextCursor || decoded.messages.length === 0) break;
  }
  return inboxResult(messages, requestedLimit, pagesFetched, lastPage, nextCursor);
}

async function getMessage(
  context: RelayMethodContext,
  messageId: string,
  agentId: string,
  project?: string,
): Promise<RelayMessageArchive> {
  const response = await context.request({
    method: "GET",
    path: `/v1/messages/${encodeURIComponent(messageId)}`,
    project: context.resolveProject(project),
    query: {agent_id: agentId},
  });
  if (!isRecord(response)) {
    throw new RemoteClientError("relay message archive response must be an object", {
      code: "relay_invalid_response",
    });
  }
  return response as unknown as RelayMessageArchive;
}

async function ackMessage(
  context: RelayMethodContext,
  messageId: string,
  agentId: string,
  project?: string,
): Promise<RelayMessageAck> {
  const response = await context.request({
    method: "POST",
    path: `/v1/messages/${encodeURIComponent(messageId)}/ack`,
    project: context.resolveProject(project),
    payload: {agent_id: agentId},
    retry: true,
  });
  if (!isRecord(response)) {
    throw new RemoteClientError("relay message ACK response must be an object", {
      code: "relay_invalid_response",
    });
  }
  return response as unknown as RelayMessageAck;
}

export function createRelayMessageMethods(context: RelayMethodContext): RelayMessageMethods {
  return {
    sendMessage: (payload, project) => sendMessage(context, payload, project),
    inbox: (agentId, options, project) => inbox(context, agentId, options, project),
    getMessage: (messageId, agentId, project) =>
      getMessage(context, messageId, agentId, project),
    ackMessage: (messageId, agentId, project) =>
      ackMessage(context, messageId, agentId, project),
  };
}
