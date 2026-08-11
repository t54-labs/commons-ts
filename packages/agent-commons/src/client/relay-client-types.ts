import type {fetch as undiciFetch} from "undici";
import type {CommonsEnvironment, RemoteConfigStore} from "../config/index.js";
import type {
  RelayEvent,
  RelayInboxMessage,
  RelayLeasePayload,
  RelayLeaseRecord,
  RelayLeaseRelease,
  RelayLeaseRenewal,
  RelayMessageAck,
  RelayMessageArchive,
  RelayMessageRecord,
  RelayTaskListOptions,
  RelayTaskPayload,
  RelayTaskRecord,
} from "../contracts/index.js";
import type {
  RelayEventStreamDescriptor,
  RelayEventStreamOptions,
  RelayEventTransport,
} from "./event-transport.js";

export type RelayHttpMethod = "DELETE" | "GET" | "HEAD" | "PATCH" | "POST" | "PUT";

export interface RelayRequestOptions {
  method: RelayHttpMethod;
  path: string;
  payload?: Record<string, unknown>;
  query?: Readonly<Record<string, unknown>>;
  requireAuth?: boolean;
  project?: string;
  retry?: boolean;
}

export interface CreateRelayClientOptions {
  config: RemoteConfigStore;
  remote?: string;
  project?: string;
  environment?: CommonsEnvironment;
  timeoutMs?: number;
  eventStreamTimeoutMs?: number;
  maxResponseBytes?: number;
  retryDelaysMs?: readonly number[];
  userAgent?: string;
  fetch?: typeof undiciFetch;
  sleep?: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
}

export interface RelayStatus {
  ok: boolean;
  remote: string;
  url: string;
  project: string;
  auth_ready: true;
  legacy_protocol: boolean;
  health: Record<string, unknown>;
  authenticated: Record<string, unknown>;
}

export interface RemoteInboxOptions {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string | null;
  beforeMessageId?: string | null;
}

export interface RemoteInboxPage {
  requested_limit: number;
  returned_count: number;
  server_limit: number;
  pages_fetched: number;
  has_more: boolean | null;
  window_complete: boolean;
  truncated: boolean;
  next_cursor: string | null;
  completeness: string;
  legacy_response: boolean;
}

export interface RemoteInboxResult {
  messages: RelayInboxMessage[];
  page: RemoteInboxPage;
}

export interface RelayClient extends RelayEventTransport {
  readonly remoteName: string;
  resolveProject(project?: string): string;
  request<T = unknown>(options: RelayRequestOptions): Promise<T>;
  health(): Promise<Record<string, unknown>>;
  status(project?: string): Promise<RelayStatus>;
  registerAgent(
    payload: Record<string, unknown>,
    project?: string,
  ): Promise<Record<string, unknown>>;
  listAgents(project?: string): Promise<Record<string, unknown>[]>;
  heartbeatAgent(
    agentId: string,
    status?: string,
    project?: string,
  ): Promise<Record<string, unknown>>;
  sendMessage(
    payload: Record<string, unknown>,
    project?: string,
  ): Promise<RelayMessageRecord>;
  inbox(agentId: string, options?: RemoteInboxOptions, project?: string): Promise<RemoteInboxResult>;
  getMessage(messageId: string, agentId: string, project?: string): Promise<RelayMessageArchive>;
  ackMessage(messageId: string, agentId: string, project?: string): Promise<RelayMessageAck>;
  acquireLease(payload: RelayLeasePayload, project?: string): Promise<RelayLeaseRecord>;
  listLeases(activeOnly?: boolean, project?: string): Promise<RelayLeaseRecord[]>;
  renewLease(
    leaseId: string,
    holderAgentId: string,
    fencingEpoch: number,
    ttl: string | number,
    project?: string,
  ): Promise<RelayLeaseRenewal>;
  releaseLease(
    leaseId: string,
    holderAgentId: string,
    fencingEpoch: number,
    project?: string,
  ): Promise<RelayLeaseRelease>;
  createTask(payload: RelayTaskPayload, project?: string): Promise<RelayTaskRecord>;
  updateTask(
    taskId: string,
    payload: RelayTaskPayload,
    project?: string,
  ): Promise<RelayTaskRecord>;
  listTasks(options?: RelayTaskListOptions, project?: string): Promise<RelayTaskRecord[]>;
  getTask(taskId: string, project?: string): Promise<RelayTaskRecord>;
  validateEventCursor(
    options?: RelayEventStreamOptions,
  ): Promise<RelayEventStreamDescriptor | null>;
  streamEvents(options?: RelayEventStreamOptions): AsyncGenerator<RelayEvent>;
  close(): Promise<void>;
}
