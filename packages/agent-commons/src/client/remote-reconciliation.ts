import type {EventCursorStore} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import type {RemoteClientError} from "../contracts/index.js";
import type {DateFactory} from "../core/index.js";
import {utcTimestamp} from "../core/index.js";
import type {
  RecordRemoteSubscriptionEventResult,
  RemoteSubscriptionSnapshot,
  RemoteSubscriptionStore,
} from "../storage/index.js";
import type {RelayEvent} from "../contracts/index.js";
import type {EventStreamReset, ReconciliationReason} from "./event-subscriber.js";
import {runEventSubscriber} from "./event-subscriber.js";
import type {RelayEventTransport} from "./event-transport.js";
import type {RelayClient, RemoteInboxResult} from "./relay-client.js";

const DEFAULT_INBOX_PAGE_SIZE = 200;
const DEFAULT_MAX_INBOX_MESSAGES = 10_000;
const DEFAULT_TASK_LIMIT = 500;

export interface RemoteReconciliationServiceOptions {
  client: RelayClient;
  store: RemoteSubscriptionStore;
  subscriber: string;
  agentId: string;
  project?: string;
  inboxPageSize?: number;
  maxInboxMessages?: number;
  taskLimit?: number;
  now?: DateFactory;
  onEventPersisted?(event: RelayEvent, result: RecordRemoteSubscriptionEventResult): void;
  onReconciled?(snapshot: RemoteSubscriptionSnapshot): Promise<void> | void;
}

export interface RemoteReconciliationService {
  readonly remote: string;
  readonly project: string;
  readonly subscriber: string;
  readonly agentId: string;
  applyEvent(event: RelayEvent): void;
  resetStream(reset: EventStreamReset): void;
  reconcile(reason: ReconciliationReason, eventId: number): Promise<void>;
}

export interface RunRemoteSubscriptionOptions extends RemoteReconciliationServiceOptions {
  transport?: RelayEventTransport;
  cursorStore: EventCursorStore;
  signal: AbortSignal;
  onConnectionError?(error: RemoteClientError): Promise<void> | void;
  retryDelaysMs?: readonly number[];
  healthyStreamMinimumMs?: number;
  jitter?: (milliseconds: number) => number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return value;
}

async function collectInbox(
  client: RelayClient,
  agentId: string,
  project: string,
  pageSize: number,
  maximum: number,
): Promise<RemoteInboxResult> {
  const messages: RemoteInboxResult["messages"] = [];
  let cursor: string | null = null;
  let pagesFetched = 0;
  let lastPage: RemoteInboxResult["page"] | null = null;
  const seen = new Set<string>();
  while (messages.length < maximum) {
    const previousCursor: string | null = cursor;
    const previousCount = messages.length;
    const result = await client.inbox(
      agentId,
      {unreadOnly: true, limit: Math.min(pageSize, maximum - messages.length), cursor},
      project,
    );
    pagesFetched += result.page.pages_fetched;
    lastPage = result.page;
    for (const message of result.messages) {
      const key: unknown = message["message_id"];
      if (
        typeof key !== "string"
        || key.length === 0
        || key.length > 512
        || key.trim() !== key
        || key.includes("\0")
      ) {
        throw new CommonsError("Relay inbox contains a message without a valid id", {
          code: "remote_inbox_invalid_message",
        });
      }
      if (seen.has(key)) continue;
      seen.add(key);
      messages.push(message);
    }
    cursor = result.page.next_cursor;
    if (!result.page.has_more || !cursor || result.messages.length === 0) break;
    if (cursor === previousCursor || messages.length === previousCount) break;
  }
  const incomplete = Boolean(lastPage?.has_more && cursor);
  return {
    messages,
    page: {
      requested_limit: maximum,
      returned_count: messages.length,
      server_limit: lastPage?.server_limit ?? pageSize,
      pages_fetched: pagesFetched,
      has_more: lastPage?.has_more ?? null,
      window_complete: !incomplete && Boolean(lastPage?.window_complete),
      truncated: incomplete || Boolean(lastPage?.truncated),
      next_cursor: cursor,
      completeness: incomplete ? "bounded_partial" : (lastPage?.completeness ?? "complete_empty"),
      legacy_response: Boolean(lastPage?.legacy_response),
    },
  };
}

export function createRemoteReconciliationService(
  options: RemoteReconciliationServiceOptions,
): RemoteReconciliationService {
  const remote = options.client.remoteName;
  const project = options.client.resolveProject(options.project);
  const subscriber = options.subscriber.trim();
  const agentId = options.agentId.trim();
  if (!subscriber) throw new RangeError("subscriber is required");
  if (!agentId) throw new RangeError("agentId is required");
  const inboxPageSize = positiveInteger(
    options.inboxPageSize ?? DEFAULT_INBOX_PAGE_SIZE,
    "inboxPageSize",
  );
  const maxInboxMessages = positiveInteger(
    options.maxInboxMessages ?? DEFAULT_MAX_INBOX_MESSAGES,
    "maxInboxMessages",
  );
  const taskLimit = positiveInteger(options.taskLimit ?? DEFAULT_TASK_LIMIT, "taskLimit");
  const now = options.now ?? (() => new Date());

  return {
    remote,
    project,
    subscriber,
    agentId,
    applyEvent: (event) => {
      const result = options.store.recordEvent({
        remote,
        project,
        subscriber,
        event,
        received_at: utcTimestamp(now),
      });
      options.onEventPersisted?.(event, result);
    },
    resetStream: () => {
      options.store.resetStream({remote, project, subscriber});
    },
    reconcile: async (reason, eventId) => {
      const [status, agents, inbox, tasks, leases] = await Promise.all([
        options.client.status(project),
        options.client.listAgents(project),
        collectInbox(
          options.client,
          agentId,
          project,
          inboxPageSize,
          maxInboxMessages,
        ),
        options.client.listTasks({limit: taskLimit}, project),
        options.client.listLeases(true, project),
      ]);
      const snapshot: RemoteSubscriptionSnapshot = {
        remote,
        project,
        subscriber,
        agent_id: agentId,
        event_id: eventId,
        reason,
        state: {
          status,
          agents,
          inbox,
          tasks: {
            items: tasks,
            requested_limit: taskLimit,
            window_complete: tasks.length < taskLimit,
          },
          leases,
        },
        reconciled_at: utcTimestamp(now),
      };
      options.store.saveSnapshot(snapshot);
      await options.onReconciled?.(snapshot);
    },
  };
}

export async function runRemoteSubscription(options: RunRemoteSubscriptionOptions): Promise<void> {
  const service = createRemoteReconciliationService(options);
  await runEventSubscriber({
    transport: options.transport ?? options.client,
    cursorStore: options.cursorStore,
    subscriber: service.subscriber,
    project: service.project,
    signal: options.signal,
    applyEvent: service.applyEvent,
    onStreamReset: service.resetStream,
    reconcile: service.reconcile,
    ...(options.onConnectionError ? {onConnectionError: options.onConnectionError} : {}),
    ...(options.retryDelaysMs ? {retryDelaysMs: options.retryDelaysMs} : {}),
    ...(options.healthyStreamMinimumMs === undefined
      ? {}
      : {healthyStreamMinimumMs: options.healthyStreamMinimumMs}),
    ...(options.jitter ? {jitter: options.jitter} : {}),
    ...(options.sleep ? {sleep: options.sleep} : {}),
  });
}
