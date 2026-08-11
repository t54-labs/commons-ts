import {Agent, EnvHttpProxyAgent, fetch as undiciFetch} from "undici";
import type {Dispatcher, Response as UndiciResponse} from "undici";
import type {
  CommonsEnvironment,
  RemoteConfigStore,
  RemoteDefinition,
} from "../config/index.js";
import {
  RELAY_LEASE_MODES,
  RELAY_TASK_STATUSES,
  RemoteClientError,
  RemotePolicyDenied,
} from "../contracts/index.js";
import type {
  RelayEvent,
  RelayInboxMessage,
  RelayLeasePayload,
  RelayLeaseRecord,
  RelayLeaseRelease,
  RelayLeaseRenewal,
  RelayLeaseState,
  RelayMessageAck,
  RelayMessageArchive,
  RelayMessageRecord,
  RelayTaskListOptions,
  RelayTaskPayload,
  RelayTaskRecord,
} from "../contracts/index.js";
import {
  canonicalJson,
  canonicalResourceId,
  posixShellJoin,
  relayLeaseTtlSeconds,
} from "../core/index.js";
import {normalizeRegisteredRuntime} from "../runtime/index.js";
import type {
  RelayEventStreamDescriptor,
  RelayEventStreamOptions,
  RelayEventTransport,
} from "./event-transport.js";
import {parseRelayEventStream} from "./sse.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1_048_576;
const DEFAULT_RETRY_DELAYS_MS = [100, 300] as const;
const DEFAULT_EVENT_STREAM_TIMEOUT_MS = 35_000;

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

interface RelayErrorPayload {
  error?: unknown;
  error_code?: unknown;
  error_source?: unknown;
  details?: unknown;
  remediation?: unknown;
}

interface CanonicalProjectBinding {
  requestedProject: string;
  canonicalProjectId: string;
  statusSupported: boolean;
}

function proxyValue(environment: CommonsEnvironment, uppercase: string, lowercase: string): string {
  return environment[uppercase] ?? environment[lowercase] ?? "";
}

function isLoopback(url: URL): boolean {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return (
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname.startsWith("127.") ||
    hostname.startsWith("::ffff:127.")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizedDetails(value: unknown): Record<string, unknown> {
  return isRecord(value) ? {...value} : {};
}

function messageFrom(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

const RELAY_LEASE_STATES = new Set<RelayLeaseState>([
  "active",
  "expired",
  "released",
  "force_released",
]);

function invalidLeaseResponse(message: string): RemoteClientError {
  return new RemoteClientError(message, {
    code: "relay_invalid_response",
    remediation: "Check that the remote runs a compatible Commons Relay.",
  });
}

function invalidTaskResponse(message: string): RemoteClientError {
  return new RemoteClientError(message, {
    code: "relay_invalid_response",
    remediation: "Check that the remote runs a compatible Commons Relay.",
  });
}

function relayTaskRecord(
  value: unknown,
  context: string,
  expected: {projectId?: string; taskId?: string} = {},
): RelayTaskRecord {
  if (!isRecord(value)) throw invalidTaskResponse(`${context} must be an object`);
  const owner = value["owner"];
  const nullableStrings = [
    "summary",
    "owner_agent_id",
    "current_step",
    "next_step",
    "blocked_reason",
    "completed_at",
  ];
  if (
    typeof value["task_id"] !== "string" ||
    typeof value["project_id"] !== "string" ||
    typeof value["title"] !== "string" ||
    !RELAY_TASK_STATUSES.includes(value["status"] as (typeof RELAY_TASK_STATUSES)[number]) ||
    !Number.isSafeInteger(value["version"]) ||
    Number(value["version"]) < 1 ||
    typeof value["created_at"] !== "string" ||
    typeof value["updated_at"] !== "string" ||
    nullableStrings.some(
      (field) => value[field] !== null && typeof value[field] !== "string",
    ) ||
    (value["progress_percent"] !== null &&
      (!Number.isSafeInteger(value["progress_percent"]) ||
        Number(value["progress_percent"]) < 0 ||
        Number(value["progress_percent"]) > 100)) ||
    !Array.isArray(value["blocked_by"]) ||
    value["blocked_by"].some((item) => typeof item !== "string") ||
    (owner !== null &&
      (!isRecord(owner) ||
        typeof owner["agent_id"] !== "string" ||
        (owner["handle"] !== null && typeof owner["handle"] !== "string") ||
        (owner["contact_code"] !== null && typeof owner["contact_code"] !== "string") ||
        typeof owner["runtime"] !== "string" ||
        typeof owner["status"] !== "string" ||
        typeof owner["heartbeat_at"] !== "string" ||
        !new Set(["idle", "offline", "online"]).has(String(owner["presence"])) ||
        typeof owner["active"] !== "boolean" ||
        typeof owner["last_seen_at"] !== "string" ||
        !Number.isSafeInteger(owner["last_seen_seconds"])))
  ) {
    throw invalidTaskResponse(`${context} has invalid task fields`);
  }
  if (
    (expected.projectId !== undefined && value["project_id"] !== expected.projectId) ||
    (expected.taskId !== undefined && value["task_id"] !== expected.taskId)
  ) {
    throw invalidTaskResponse(`${context} does not match the request context`);
  }
  return value as unknown as RelayTaskRecord;
}

interface ExpectedLeaseContext {
  projectId?: string;
  leaseId?: string;
  holderAgentId?: string;
  resourceId?: string;
  canonicalResourceId?: string;
  mode?: string;
  fencingEpoch?: number;
}

function relayLeaseRecord(
  value: unknown,
  context: string,
  expected: ExpectedLeaseContext = {},
): RelayLeaseRecord {
  if (!isRecord(value)) throw invalidLeaseResponse(`${context} must be an object`);
  const mode = value["mode"];
  const state = value["state"];
  const holderAgentId = value["holder_agent_id"];
  const reason = value["reason"];
  const releasedAt = value["released_at"];
  if (
    typeof value["lease_id"] !== "string" ||
    typeof value["project_id"] !== "string" ||
    typeof value["resource_id"] !== "string" ||
    typeof value["canonical_resource_id"] !== "string" ||
    !RELAY_LEASE_MODES.includes(mode as (typeof RELAY_LEASE_MODES)[number]) ||
    !RELAY_LEASE_STATES.has(state as RelayLeaseState) ||
    (holderAgentId !== null && typeof holderAgentId !== "string") ||
    (reason !== null && typeof reason !== "string") ||
    !Number.isSafeInteger(value["fencing_epoch"]) ||
    typeof value["acquired_at"] !== "string" ||
    typeof value["expires_at"] !== "number" ||
    !Number.isFinite(value["expires_at"]) ||
    (releasedAt !== null && typeof releasedAt !== "string")
  ) {
    throw invalidLeaseResponse(`${context} has invalid lease fields`);
  }
  if (
    (expected.projectId !== undefined && value["project_id"] !== expected.projectId) ||
    (expected.leaseId !== undefined && value["lease_id"] !== expected.leaseId) ||
    (expected.holderAgentId !== undefined &&
      value["holder_agent_id"] !== expected.holderAgentId) ||
    (expected.resourceId !== undefined && value["resource_id"] !== expected.resourceId) ||
    (expected.canonicalResourceId !== undefined &&
      value["canonical_resource_id"] !== expected.canonicalResourceId) ||
    (expected.mode !== undefined && value["mode"] !== expected.mode) ||
    (expected.fencingEpoch !== undefined &&
      value["fencing_epoch"] !== expected.fencingEpoch)
  ) {
    throw invalidLeaseResponse(`${context} does not match the request context`);
  }
  return value as unknown as RelayLeaseRecord;
}

function requiredLeaseString(value: unknown, field: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new RemoteClientError(`lease ${field} must be a non-empty string`, {
    code: "relay_payload_invalid",
    details: {field},
  });
}

function leaseFencingEpoch(value: number): number {
  if (Number.isSafeInteger(value)) return value;
  throw new RemoteClientError("lease fencing_epoch must be a safe integer", {
    code: "relay_payload_invalid",
    details: {field: "fencing_epoch"},
  });
}

function requestedLeaseMode(value: unknown): string {
  const mode = value === null || value === undefined ? "write" : value;
  if (
    typeof mode === "string" &&
    RELAY_LEASE_MODES.includes(mode as (typeof RELAY_LEASE_MODES)[number])
  ) {
    return mode;
  }
  throw new RemoteClientError("lease mode is invalid", {
    code: "relay_payload_invalid",
    details: {field: "mode"},
  });
}

function requestedCanonicalResourceId(resourceId: string): string {
  try {
    return canonicalResourceId(resourceId);
  } catch (error: unknown) {
    throw new RemoteClientError("lease resource_id is invalid", {
      code: "relay_payload_invalid",
      details: {field: "resource_id"},
      cause: error,
    });
  }
}

function renewalTtlArgument(payload: RelayLeasePayload): string {
  if (payload["ttl"] !== null && payload["ttl"] !== undefined && payload["ttl"] !== "") {
    return String(payload["ttl"]);
  }
  if (payload["ttl_seconds"] !== null && payload["ttl_seconds"] !== undefined) {
    return `${relayLeaseTtlSeconds(payload)}s`;
  }
  return "30m";
}

function errorFromResponse(status: number, payload: unknown): RemoteClientError {
  const body = isRecord(payload) ? (payload as RelayErrorPayload) : {};
  const code = messageFrom(body.error_code, `relay_http_${status}`);
  const details: Record<string, unknown> = {
    ...normalizedDetails(body.details),
    http_status: status,
  };
  const remediation =
    typeof body.remediation === "string" && body.remediation.length > 0
      ? body.remediation
      : undefined;
  if (remediation !== undefined && details["remediation"] === undefined) {
    details["remediation"] = remediation;
  }
  const message = messageFrom(body.error, `relay http error ${status}`);
  if (status === 409) return new RemotePolicyDenied(message, details, code, remediation);
  return new RemoteClientError(message, {
    code,
    source: messageFrom(body.error_source, "commons-relay"),
    details,
    ...(remediation === undefined ? {} : {remediation}),
  });
}

function missingStatusEndpoint(error: unknown): boolean {
  return error instanceof RemoteClientError
    && (error.code === "relay_http_404" || Number(error.details["http_status"]) === 404);
}

async function errorFromHttpResponse(
  response: UndiciResponse,
  maxResponseBytes: number,
): Promise<RemoteClientError> {
  try {
    return errorFromResponse(response.status, await readBoundedJson(response, maxResponseBytes));
  } catch (error: unknown) {
    if (error instanceof RemoteClientError && error.code === "relay_response_too_large") throw error;
    return errorFromResponse(response.status, {});
  }
}

function cookiePair(response: UndiciResponse): string {
  const pair = response.headers.get("set-cookie")?.split(";", 1)[0]?.trim() ?? "";
  const separator = pair.indexOf("=");
  if (
    separator <= 0 ||
    separator === pair.length - 1 ||
    !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u.test(pair.slice(0, separator)) ||
    !/^[A-Za-z0-9._-]+$/u.test(pair.slice(separator + 1))
  ) {
    throw new RemoteClientError("Relay console session did not return a valid cookie", {
      code: "relay_invalid_response",
      remediation: "Check that the remote runs a compatible Commons Relay.",
    });
  }
  return pair;
}

async function readBoundedJson(
  response: UndiciResponse,
  maxResponseBytes: number,
): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
    await response.body?.cancel();
    throw new RemoteClientError("relay response exceeds the client limit", {
      code: "relay_response_too_large",
      details: {max_bytes: maxResponseBytes, content_length: declaredLength},
      remediation: "Request a smaller page or reduce the coordination payload size.",
    });
  }
  if (!response.body) return {};
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    byteLength += value.byteLength;
    if (byteLength > maxResponseBytes) {
      await reader.cancel();
      throw new RemoteClientError("relay response exceeds the client limit", {
        code: "relay_response_too_large",
        details: {max_bytes: maxResponseBytes},
        remediation: "Request a smaller page or reduce the coordination payload size.",
      });
    }
    chunks.push(value);
  }
  if (byteLength === 0) return {};
  const body = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
  try {
    return JSON.parse(body) as unknown;
  } catch (error: unknown) {
    throw new RemoteClientError("relay returned invalid JSON", {
      code: "relay_invalid_response",
      details: {status: response.status, content_type: response.headers.get("content-type")},
      remediation: "Check that the configured URL points to a compatible Commons Relay.",
      cause: error,
    });
  }
}

function requestUrl(remote: RemoteDefinition, path: string, query: Record<string, unknown>): URL {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  let url: URL;
  try {
    url = new URL(`${remote.url.replace(/\/+$/u, "")}${suffix}`);
  } catch (error: unknown) {
    throw new RemoteClientError(`invalid relay url: ${remote.url}`, {
      code: "relay_url_invalid",
      remediation: "Configure the remote with a valid HTTP or HTTPS URL.",
      cause: error,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RemoteClientError(`invalid relay url: ${remote.url}`, {
      code: "relay_url_invalid",
      remediation: "Configure the remote with a valid HTTP or HTTPS URL.",
    });
  }
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined) url.searchParams.set(key, String(value));
  }
  return url;
}

function projectMismatch(
  project: string,
  field: "payload_project_id" | "query_project_id",
  embedded: unknown,
): RemoteClientError {
  return new RemoteClientError(
    `project context does not match the request ${field === "payload_project_id" ? "payload" : "query"}`,
    {
      code: "project_context_mismatch",
      details: {project, [field]: embedded},
      remediation: "Use one --project value for the entire command.",
    },
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function serializePayload(payload: Record<string, unknown>): string {
  try {
    return canonicalJson(payload);
  } catch (error: unknown) {
    throw new RemoteClientError("relay request payload must contain canonical JSON values", {
      code: "relay_payload_invalid",
      remediation: "Remove undefined, non-finite, function, symbol, and bigint values.",
      cause: error,
    });
  }
}

export function createRelayClient(options: CreateRelayClientOptions): RelayClient {
  const remoteName = options.remote ?? "default";
  const environment = options.environment ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const eventStreamTimeoutMs = options.eventStreamTimeoutMs ?? DEFAULT_EVENT_STREAM_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const fetch = options.fetch ?? undiciFetch;
  const sleep = options.sleep ?? delay;
  const userAgent = options.userAgent ?? "Commons/0.5.0-alpha.2";
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RemoteClientError("relay timeout must be a positive integer", {
      code: "relay_timeout_invalid",
    });
  }
  if (!Number.isSafeInteger(eventStreamTimeoutMs) || eventStreamTimeoutMs <= 0) {
    throw new RemoteClientError("relay event stream timeout must be a positive integer", {
      code: "relay_timeout_invalid",
    });
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new RemoteClientError("relay response limit must be a positive integer", {
      code: "relay_response_limit_invalid",
    });
  }
  if (retryDelaysMs.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new RemoteClientError("relay retry delays must be non-negative integers", {
      code: "relay_retry_delay_invalid",
    });
  }

  const directDispatcher = new Agent();
  const proxyOptions = {
    httpProxy: proxyValue(environment, "HTTP_PROXY", "http_proxy"),
    httpsProxy: proxyValue(environment, "HTTPS_PROXY", "https_proxy"),
    noProxy: proxyValue(environment, "NO_PROXY", "no_proxy"),
  };
  let remoteDispatcher: EnvHttpProxyAgent | undefined;
  let closed = false;
  const activeStreamControllers = new Set<AbortController>();

  function cancelledRequest(cause?: unknown): RemoteClientError {
    return new RemoteClientError("relay request was cancelled", {
      code: "relay_request_cancelled",
      ...(cause === undefined ? {} : {cause}),
    });
  }

  async function retrySleep(milliseconds: number): Promise<void> {
    if (!options.signal) {
      await sleep(milliseconds);
      return;
    }
    if (options.signal.aborted) throw cancelledRequest();
    let resolveAbort!: () => void;
    const onAbort = (): void => resolveAbort();
    const aborted = new Promise<void>((resolve) => {
      resolveAbort = resolve;
      options.signal?.addEventListener("abort", onAbort, {once: true});
    });
    try {
      await Promise.race([sleep(milliseconds), aborted]);
    } finally {
      options.signal.removeEventListener("abort", onAbort);
    }
    if (options.signal.aborted) throw cancelledRequest();
  }

  function dispatcherFor(url: URL): Dispatcher {
    if (isLoopback(url)) return directDispatcher;
    if (remoteDispatcher) return remoteDispatcher;
    try {
      remoteDispatcher = new EnvHttpProxyAgent(proxyOptions);
      return remoteDispatcher;
    } catch (error: unknown) {
      throw new RemoteClientError("relay proxy configuration is invalid", {
        code: "relay_proxy_invalid",
        remediation: "Check HTTP_PROXY, HTTPS_PROXY, and NO_PROXY.",
        cause: error,
      });
    }
  }

  function currentRemote(): RemoteDefinition {
    return options.config.get(remoteName);
  }

  function resolveProject(project?: string): string {
    const resolved = project || options.project || currentRemote().project;
    if (resolved) return resolved;
    throw new RemoteClientError(
      "project is required; pass --project or set a default project on the remote",
      {
        code: "project_context_required",
        remediation:
          "Pass --project <project>, enroll this workspace with a remote project, or configure a default with commons remote add --project <project>.",
      },
    );
  }

  async function request<T = unknown>(requestOptions: RelayRequestOptions): Promise<T> {
    if (closed) {
      throw new RemoteClientError("relay client is closed", {code: "relay_client_closed"});
    }
    const remote = currentRemote();
    const method = requestOptions.method;
    let payload = requestOptions.payload === undefined ? undefined : {...requestOptions.payload};
    const query = {...requestOptions.query};
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": userAgent,
    };
    if (requestOptions.project) {
      const project = requestOptions.project;
      headers["X-Commons-Project"] = project;
      if (["PATCH", "POST", "PUT"].includes(method)) {
        const embedded = payload?.["project_id"];
        if (embedded !== undefined && embedded !== null && embedded !== "" && embedded !== project) {
          throw projectMismatch(project, "payload_project_id", embedded);
        }
        payload ??= {};
        payload["project_id"] = project;
      } else {
        const embedded = query["project_id"];
        if (embedded !== undefined && embedded !== null && embedded !== "" && embedded !== project) {
          throw projectMismatch(project, "query_project_id", embedded);
        }
        query["project_id"] = project;
      }
    }
    const url = requestUrl(remote, requestOptions.path, query);
    const pathname = url.pathname.replace(/\/+$/u, "");
    if (method === "POST" && pathname.endsWith("/v1/agents/register")) {
      payload ??= {};
      payload["runtime"] = normalizeRegisteredRuntime(payload["runtime"]);
    }
    if (requestOptions.requireAuth ?? true) {
      headers["Authorization"] = `Bearer ${options.config.tokenFor(remote)}`;
    }
    const body = payload === undefined ? undefined : serializePayload(payload);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const retry = requestOptions.retry ?? (method === "GET" || method === "HEAD");
    const dispatcher = dispatcherFor(url);

    for (let attempt = 0; ; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const requestSignal = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
      try {
        const response = await fetch(url, {
          method,
          headers,
          ...(body === undefined ? {} : {body}),
          dispatcher,
          signal: requestSignal,
          redirect: "error",
        });
        if ([502, 503, 504].includes(response.status) && retry && attempt < retryDelaysMs.length) {
          await response.body?.cancel();
          clearTimeout(timer);
          await retrySleep(retryDelaysMs[attempt] ?? 0);
          continue;
        }
        if (!response.ok) throw await errorFromHttpResponse(response, maxResponseBytes);
        const responsePayload = await readBoundedJson(response, maxResponseBytes);
        return responsePayload as T;
      } catch (error: unknown) {
        if (error instanceof RemoteClientError) throw error;
        const failure = options.signal?.aborted
          ? cancelledRequest(error)
          : controller.signal.aborted
          ? new RemoteClientError(`relay request timed out after ${timeoutMs}ms`, {
              code: "relay_timeout",
              details: {timeout_ms: timeoutMs},
              remediation: "Check Relay reachability or increase the configured client timeout.",
              cause: error,
            })
          : new RemoteClientError(`relay connection failed: ${String(error)}`, {
              code: "relay_connection_failed",
              remediation: "Check the relay URL, DNS, TLS, proxy, and network reachability.",
              cause: error,
            });
        if (!retry || attempt >= retryDelaysMs.length) throw failure;
        if (options.signal?.aborted) throw failure;
        clearTimeout(timer);
        await retrySleep(retryDelaysMs[attempt] ?? 0);
        continue;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async function canonicalProject(project?: string): Promise<CanonicalProjectBinding> {
    const requestedProject = resolveProject(project);
    // Project display names can be unrelated to their durable ids, so local
    // normalization cannot prove the binding. Establish it through the
    // authenticated status route, then send that canonical id and require
    // exact equality from every task/lease response and denial thereafter.
    let response: unknown;
    try {
      response = await request<unknown>({
        method: "GET",
        path: "/v1/status",
        project: requestedProject,
      });
    } catch (error: unknown) {
      if (!missingStatusEndpoint(error)) throw error;
      return {
        requestedProject,
        canonicalProjectId: requestedProject,
        statusSupported: false,
      };
    }
    if (
      !isRecord(response)
      || response["ok"] !== true
      || typeof response["project_id"] !== "string"
      || response["project_id"].length === 0
    ) {
      throw new RemoteClientError("Relay status did not bind the requested Project", {
        code: "relay_invalid_response",
        remediation: "Check that the remote runs a compatible Commons Relay.",
      });
    }
    return {
      requestedProject,
      canonicalProjectId: response["project_id"],
      statusSupported: true,
    };
  }

  async function requireBoundProject(
    observedProjectId: string,
    binding: CanonicalProjectBinding,
    invalidResponse: () => RemoteClientError,
  ): Promise<void> {
    if (observedProjectId === binding.canonicalProjectId) return;
    const refreshed = await canonicalProject(binding.requestedProject);
    if (refreshed.statusSupported && observedProjectId === refreshed.canonicalProjectId) return;
    throw invalidResponse();
  }

  function canonicalProjectPayload<T extends Readonly<Record<string, unknown>>>(
    payload: T,
    requestedProject: string,
    canonicalProjectId: string,
  ): Record<string, unknown> {
    const embedded = payload["project_id"];
    if (
      embedded !== undefined
      && embedded !== null
      && embedded !== ""
      && embedded !== requestedProject
      && embedded !== canonicalProjectId
    ) {
      throw projectMismatch(requestedProject, "payload_project_id", embedded);
    }
    return {...payload, project_id: canonicalProjectId};
  }

  async function health(): Promise<Record<string, unknown>> {
    const response = await request<unknown>({
      method: "GET",
      path: "/health",
      requireAuth: false,
    });
    if (!isRecord(response)) {
      throw new RemoteClientError("relay health response must be an object", {
        code: "relay_invalid_response",
      });
    }
    return response;
  }

  async function listAgents(project?: string): Promise<Record<string, unknown>[]> {
    const response = await request<unknown>({
      method: "GET",
      path: "/v1/agents",
      project: resolveProject(project),
    });
    if (!Array.isArray(response) || response.some((item) => !isRecord(item))) {
      throw new RemoteClientError("relay Agent list response must be an array of objects", {
        code: "relay_invalid_response",
      });
    }
    return response as Record<string, unknown>[];
  }

  async function status(project?: string): Promise<RelayStatus> {
    const remote = currentRemote();
    const healthResponse = await health();
    const resolvedProject = resolveProject(project);
    let authenticated: Record<string, unknown>;
    let legacyProtocol = false;
    try {
      const response = await request<unknown>({
        method: "GET",
        path: "/v1/status",
        project: resolvedProject,
      });
      if (!isRecord(response)) throw new RemoteClientError("relay status response must be an object");
      authenticated = response;
    } catch (error: unknown) {
      if (!missingStatusEndpoint(error)) throw error;
      await listAgents(resolvedProject);
      authenticated = {ok: true, project_id: resolvedProject, protocol_version: "legacy"};
      legacyProtocol = true;
    }
    return {
      ok: Boolean(healthResponse["ok"] && authenticated["ok"]),
      remote: remoteName,
      url: remote.url,
      project: resolvedProject,
      auth_ready: true,
      legacy_protocol: legacyProtocol,
      health: healthResponse,
      authenticated,
    };
  }

  async function registerAgent(
    payload: Record<string, unknown>,
    project?: string,
  ): Promise<Record<string, unknown>> {
    const registration = {
      ...payload,
      runtime: normalizeRegisteredRuntime(payload["runtime"]),
    };
    const response = await request<unknown>({
      method: "POST",
      path: "/v1/agents/register",
      project: resolveProject(project),
      payload: registration,
      retry: false,
    });
    if (!isRecord(response)) {
      throw new RemoteClientError("relay Agent registration response must be an object", {
        code: "relay_invalid_response",
      });
    }
    return response;
  }

  async function heartbeatAgent(
    agentId: string,
    statusValue = "online",
    project?: string,
  ): Promise<Record<string, unknown>> {
    const response = await request<unknown>({
      method: "POST",
      path: "/v1/agents/heartbeat",
      project: resolveProject(project),
      payload: {agent_id: agentId, status: statusValue},
      retry: true,
    });
    if (!isRecord(response)) {
      throw new RemoteClientError("relay Agent heartbeat response must be an object", {
        code: "relay_invalid_response",
      });
    }
    return response;
  }

  async function sendMessage(
    payload: Record<string, unknown>,
    project?: string,
  ): Promise<RelayMessageRecord> {
    const response = await request<unknown>({
      method: "POST",
      path: "/v1/messages",
      project: resolveProject(project),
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

  async function inbox(
    agentId: string,
    inboxOptions: RemoteInboxOptions = {},
    project?: string,
  ): Promise<RemoteInboxResult> {
    const rawLimit = inboxOptions.limit ?? 50;
    if (!Number.isFinite(rawLimit)) {
      throw new RemoteClientError("inbox limit must be a finite number", {
        code: "invalid_limit",
      });
    }
    const requestedLimit = Math.max(1, Math.trunc(rawLimit));
    const messages: RelayInboxMessage[] = [];
    let nextCursor = inboxOptions.cursor ?? null;
    let firstBefore = inboxOptions.beforeMessageId ?? null;
    let pagesFetched = 0;
    let lastPage: Record<string, unknown> = {
      server_limit: 200,
      has_more: false,
      window_complete: true,
      next_cursor: null,
    };
    while (messages.length < requestedLimit) {
      const response = await request<unknown>({
        method: "GET",
        path: "/v1/inbox",
        project: resolveProject(project),
        query: {
          agent_id: agentId,
          unread_only: String(inboxOptions.unreadOnly ?? false),
          limit: requestedLimit - messages.length,
          cursor: nextCursor,
          before: firstBefore,
          envelope: "true",
        },
      });
      pagesFetched += 1;
      let pageMessages: unknown[];
      if (Array.isArray(response)) {
        const legacyCount = response.length;
        pageMessages = response;
        lastPage = {
          server_limit: legacyCount,
          has_more: null,
          window_complete: legacyCount === 0,
          truncated: requestedLimit > legacyCount && legacyCount >= 200 ? true : null,
          completeness: legacyCount === 0 ? "complete_empty" : "unknown_legacy",
          legacy_response: true,
          next_cursor: null,
        };
      } else if (isRecord(response) && Array.isArray(response["messages"])) {
        pageMessages = response["messages"];
        lastPage = isRecord(response["page"])
          ? {...response["page"]}
          : {
              server_limit: 200,
              has_more: false,
              window_complete: true,
              next_cursor: null,
            };
      } else {
        throw new RemoteClientError("relay inbox response has an invalid envelope", {
          code: "relay_invalid_response",
        });
      }
      const remaining = requestedLimit - messages.length;
      const selected = pageMessages.slice(0, remaining);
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
      firstBefore = null;
      if (!lastPage["has_more"] || !nextCursor || pageMessages.length === 0) break;
    }
    const legacyUnknown = lastPage["completeness"] === "unknown_legacy";
    const hasMore =
      typeof lastPage["has_more"] === "boolean" ? lastPage["has_more"] : null;
    const serverLimit = Number(lastPage["server_limit"] ?? 200);
    return {
      messages,
      page: {
        requested_limit: requestedLimit,
        returned_count: messages.length,
        server_limit: Number.isSafeInteger(serverLimit) ? serverLimit : 200,
        pages_fetched: pagesFetched,
        has_more: hasMore,
        window_complete: legacyUnknown ? false : !Boolean(hasMore),
        truncated: legacyUnknown ? Boolean(lastPage["truncated"]) : Boolean(hasMore),
        next_cursor: nextCursor,
        completeness:
          typeof lastPage["completeness"] === "string"
            ? lastPage["completeness"]
            : hasMore
              ? "partial"
              : "complete",
        legacy_response: Boolean(lastPage["legacy_response"]),
      },
    };
  }

  async function getMessage(
    messageId: string,
    agentId: string,
    project?: string,
  ): Promise<RelayMessageArchive> {
    const response = await request<unknown>({
      method: "GET",
      path: `/v1/messages/${encodeURIComponent(messageId)}`,
      project: resolveProject(project),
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
    messageId: string,
    agentId: string,
    project?: string,
  ): Promise<RelayMessageAck> {
    const response = await request<unknown>({
      method: "POST",
      path: `/v1/messages/${encodeURIComponent(messageId)}/ack`,
      project: resolveProject(project),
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

  async function acquireLease(
    payload: RelayLeasePayload,
    project?: string,
  ): Promise<RelayLeaseRecord> {
    const requestedProject = resolveProject(project);
    const projectBinding = await canonicalProject(requestedProject);
    const resolvedProject = projectBinding.canonicalProjectId;
    const resourceId = requiredLeaseString(payload["resource_id"], "resource_id");
    const requesterAgentId = requiredLeaseString(
      payload["holder_agent_id"],
      "holder_agent_id",
    );
    const mode = requestedLeaseMode(payload["mode"]);
    const canonicalResource = requestedCanonicalResourceId(resourceId);
    try {
      const response = await request<unknown>({
        method: "POST",
        path: "/v1/leases/acquire",
        project: resolvedProject,
        payload: canonicalProjectPayload(payload, requestedProject, resolvedProject),
        retry: false,
      });
      const lease = relayLeaseRecord(response, "relay lease acquisition response", {
        holderAgentId: requesterAgentId,
        resourceId,
        canonicalResourceId: canonicalResource,
        mode,
      });
      await requireBoundProject(
        lease.project_id,
        projectBinding,
        () => invalidLeaseResponse("relay lease acquisition response does not match the request context"),
      );
      return lease;
    } catch (error: unknown) {
      if (!(error instanceof RemotePolicyDenied)) throw error;
      const currentHolderAgentId = error.details["holder_agent_id"];
      if (
        currentHolderAgentId === null ||
        currentHolderAgentId === undefined ||
        currentHolderAgentId === ""
      ) {
        throw error;
      }
      const details = {...error.details};
      let responseProject = resolvedProject;
      if (details["project_id"] !== undefined) {
        if (typeof details["project_id"] !== "string") {
          throw invalidLeaseResponse("relay lease denial does not match the request context");
        }
        await requireBoundProject(
          details["project_id"],
          projectBinding,
          () => invalidLeaseResponse("relay lease denial does not match the request context"),
        );
        responseProject = details["project_id"];
      }
      if (details["resource_id"] !== undefined && details["resource_id"] !== resourceId) {
        throw invalidLeaseResponse("relay lease denial does not match the request context");
      }
      const holderHandle = details["holder_handle"];
      const recipient =
        typeof holderHandle === "string" && holderHandle.length > 0
          ? `@${holderHandle}`
          : String(currentHolderAgentId);
      const conflictResourceId = String(
        details["resource_id"] ?? payload["resource_id"] ?? "the resource",
      );
      const requester = requesterAgentId;
      details["coordination_recipient"] = recipient;
      const listAction = posixShellJoin([
        "commons",
        "remote",
        "lease",
        "list",
        "--remote",
        remoteName,
        "--project",
        responseProject,
        "--active",
      ]);
      if (String(currentHolderAgentId) === requester) {
        const leaseId = String(details["holder_lease_id"] ?? "");
        const fencingEpoch = String(
          details["fencing_epoch"] ?? details["holder_fencing_epoch"] ?? "",
        );
        details["same_holder"] = true;
        details["safe_next_actions"] = [
          ...(leaseId && fencingEpoch
            ? [
                posixShellJoin([
                  "commons",
                  "remote",
                  "lease",
                  "renew",
                  leaseId,
                  "--remote",
                  remoteName,
                  "--project",
                  responseProject,
                  "--ttl",
                  renewalTtlArgument(payload),
                  "--agent",
                  requester,
                  "--fencing-epoch",
                  fencingEpoch,
                ]),
              ]
            : []),
          listAction,
        ];
      } else {
        details["safe_next_actions"] = [
          posixShellJoin([
            "commons",
            "remote",
            "msg",
            "send",
            recipient,
            `Can you release ${conflictResourceId} when done?`,
            "--remote",
            remoteName,
            "--project",
            responseProject,
            "--sender",
            requester,
          ]),
          listAction,
        ];
      }
      throw new RemotePolicyDenied(error.message, details, error.code, error.remediation);
    }
  }

  async function listLeases(
    activeOnly = false,
    project?: string,
  ): Promise<RelayLeaseRecord[]> {
    const projectBinding = await canonicalProject(project);
    const resolvedProject = projectBinding.canonicalProjectId;
    const response = await request<unknown>({
      method: "GET",
      path: "/v1/leases",
      project: resolvedProject,
      query: {active: String(activeOnly)},
    });
    if (!Array.isArray(response)) {
      throw invalidLeaseResponse("relay lease list response must be an array");
    }
    const leases = response.map((item) => relayLeaseRecord(item, "relay lease list item"));
    const responseProjects = new Set(leases.map((lease) => lease.project_id));
    if (responseProjects.size > 1) {
      throw invalidLeaseResponse("relay lease list items do not match one Project");
    }
    const [responseProject] = responseProjects;
    if (responseProject !== undefined) {
      await requireBoundProject(
        responseProject,
        projectBinding,
        () => invalidLeaseResponse("relay lease list item does not match the request context"),
      );
    }
    return leases;
  }

  async function renewLease(
    leaseId: string,
    holderAgentId: string,
    fencingEpoch: number,
    ttl: string | number,
    project?: string,
  ): Promise<RelayLeaseRenewal> {
    const requestedLeaseId = requiredLeaseString(leaseId, "lease_id");
    const requestedHolder = requiredLeaseString(holderAgentId, "holder_agent_id");
    const requestedEpoch = leaseFencingEpoch(fencingEpoch);
    const projectBinding = await canonicalProject(project);
    const resolvedProject = projectBinding.canonicalProjectId;
    const response = await request<unknown>({
      method: "POST",
      path: `/v1/leases/${encodeURIComponent(requestedLeaseId)}/renew`,
      project: resolvedProject,
      payload: {
        holder_agent_id: requestedHolder,
        fencing_epoch: requestedEpoch,
        ttl,
      },
      retry: false,
    });
    if (!isRecord(response)) {
      throw invalidLeaseResponse("relay lease renewal response must be an object");
    }
    const lease = relayLeaseRecord(response, "relay lease renewal response", {
      leaseId: requestedLeaseId,
      holderAgentId: requestedHolder,
      fencingEpoch: requestedEpoch,
    });
    await requireBoundProject(
      lease.project_id,
      projectBinding,
      () => invalidLeaseResponse("relay lease renewal response does not match the request context"),
    );
    if (
      response["ok"] !== true ||
      typeof response["previous_expires_at"] !== "number" ||
      !Number.isFinite(response["previous_expires_at"]) ||
      !Number.isSafeInteger(response["ttl_seconds"]) ||
      Number(response["ttl_seconds"]) <= 0
    ) {
      throw invalidLeaseResponse("relay lease renewal response has invalid renewal fields");
    }
    return lease as RelayLeaseRenewal;
  }

  async function releaseLease(
    leaseId: string,
    holderAgentId: string,
    fencingEpoch: number,
    project?: string,
  ): Promise<RelayLeaseRelease> {
    const requestedLeaseId = requiredLeaseString(leaseId, "lease_id");
    const requestedHolder = requiredLeaseString(holderAgentId, "holder_agent_id");
    const requestedEpoch = leaseFencingEpoch(fencingEpoch);
    const resolvedProject = (await canonicalProject(project)).canonicalProjectId;
    const response = await request<unknown>({
      method: "POST",
      path: `/v1/leases/${encodeURIComponent(requestedLeaseId)}/release`,
      project: resolvedProject,
      payload: {holder_agent_id: requestedHolder, fencing_epoch: requestedEpoch},
      retry: true,
    });
    if (
      !isRecord(response) ||
      response["ok"] !== true ||
      response["lease_id"] !== requestedLeaseId ||
      response["state"] !== "released" ||
      typeof response["newly_released"] !== "boolean"
    ) {
      throw invalidLeaseResponse("relay lease release response has invalid release fields");
    }
    return response as unknown as RelayLeaseRelease;
  }

  async function createTask(
    payload: RelayTaskPayload,
    project?: string,
  ): Promise<RelayTaskRecord> {
    const requestedProject = resolveProject(project);
    const projectBinding = await canonicalProject(requestedProject);
    const resolvedProject = projectBinding.canonicalProjectId;
    const response = await request<unknown>({
      method: "POST",
      path: "/v1/tasks",
      project: resolvedProject,
      payload: canonicalProjectPayload(payload, requestedProject, resolvedProject),
      retry: false,
    });
    const task = relayTaskRecord(response, "relay task creation response");
    await requireBoundProject(
      task.project_id,
      projectBinding,
      () => invalidTaskResponse("relay task creation response does not match the request context"),
    );
    return task;
  }

  async function updateTask(
    taskId: string,
    payload: RelayTaskPayload,
    project?: string,
  ): Promise<RelayTaskRecord> {
    const requestedProject = resolveProject(project);
    const projectBinding = await canonicalProject(requestedProject);
    const resolvedProject = projectBinding.canonicalProjectId;
    const response = await request<unknown>({
      method: "PATCH",
      path: `/v1/tasks/${encodeURIComponent(taskId)}`,
      project: resolvedProject,
      payload: canonicalProjectPayload(payload, requestedProject, resolvedProject),
      retry: false,
    });
    const task = relayTaskRecord(response, "relay task update response", {
      taskId,
    });
    await requireBoundProject(
      task.project_id,
      projectBinding,
      () => invalidTaskResponse("relay task update response does not match the request context"),
    );
    return task;
  }

  async function listTasks(
    taskOptions: RelayTaskListOptions = {},
    project?: string,
  ): Promise<RelayTaskRecord[]> {
    const projectBinding = await canonicalProject(project);
    const resolvedProject = projectBinding.canonicalProjectId;
    const response = await request<unknown>({
      method: "GET",
      path: "/v1/tasks",
      project: resolvedProject,
      query: {
        status: taskOptions.status,
        owner_agent_id: taskOptions.ownerAgentId,
        limit: taskOptions.limit ?? 100,
      },
    });
    if (!Array.isArray(response)) {
      throw invalidTaskResponse("relay task list response must be an array");
    }
    const tasks = response.map((item) => relayTaskRecord(item, "relay task list item"));
    const responseProjects = new Set(tasks.map((task) => task.project_id));
    if (responseProjects.size > 1) {
      throw invalidTaskResponse("relay task list items do not match one Project");
    }
    const [responseProject] = responseProjects;
    if (responseProject !== undefined) {
      await requireBoundProject(
        responseProject,
        projectBinding,
        () => invalidTaskResponse("relay task list item does not match the request context"),
      );
    }
    return tasks;
  }

  async function getTask(taskId: string, project?: string): Promise<RelayTaskRecord> {
    const projectBinding = await canonicalProject(project);
    const resolvedProject = projectBinding.canonicalProjectId;
    const response = await request<unknown>({
      method: "GET",
      path: `/v1/tasks/${encodeURIComponent(taskId)}`,
      project: resolvedProject,
    });
    const task = relayTaskRecord(response, "relay task response", {
      taskId,
    });
    await requireBoundProject(
      task.project_id,
      projectBinding,
      () => invalidTaskResponse("relay task response does not match the request context"),
    );
    return task;
  }

  async function validateEventCursor(
    streamOptions: RelayEventStreamOptions = {},
  ): Promise<RelayEventStreamDescriptor | null> {
    const project = resolveProject(streamOptions.project);
    const afterEventId = streamOptions.afterEventId ?? 0;
    if (!Number.isSafeInteger(afterEventId) || afterEventId < 0) {
      throw new RemoteClientError("event cursor must be a non-negative safe integer", {
        code: "invalid_event_cursor",
      });
    }
    const binding = streamOptions.cursorBinding ?? {streamId: null, eventHash: null};
    let response: unknown;
    try {
      response = await request<unknown>({
        method: "GET",
        path: "/v1/events/checkpoint",
        project,
        query: {
          after: afterEventId,
          binding: "v1",
          stream_id: binding.streamId ?? undefined,
          event_hash: binding.eventHash ?? undefined,
        },
      });
    } catch (error: unknown) {
      if (
        error instanceof RemoteClientError
        && (error.code === "relay_http_404" || Number(error.details["http_status"]) === 404)
      ) {
        return null;
      }
      throw error;
    }
    if (
      !isRecord(response)
      || typeof response["stream_id"] !== "string"
      || !/^stream_[0-9a-f]{32}$/u.test(response["stream_id"])
      || !Number.isSafeInteger(response["latest_event_id"])
      || Number(response["latest_event_id"]) < 0
      || (
        response["latest_event_hash"] !== null
        && (
          typeof response["latest_event_hash"] !== "string"
          || !/^[0-9a-f]{64}$/u.test(response["latest_event_hash"])
        )
      )
    ) {
      throw new RemoteClientError("Relay event checkpoint response is invalid", {
        code: "relay_invalid_response",
      });
    }
    return {
      streamId: response["stream_id"],
      latestEventId: Number(response["latest_event_id"]),
      latestEventHash: response["latest_event_hash"] as string | null,
    };
  }

  async function* streamEvents(
    streamOptions: RelayEventStreamOptions = {},
  ): AsyncGenerator<RelayEvent> {
    if (closed) {
      throw new RemoteClientError("relay client is closed", {code: "relay_client_closed"});
    }
    const project = resolveProject(streamOptions.project);
    const afterEventId = streamOptions.afterEventId ?? 0;
    if (!Number.isSafeInteger(afterEventId) || afterEventId < 0) {
      throw new RemoteClientError("event cursor must be a non-negative safe integer", {
        code: "invalid_event_cursor",
      });
    }
    const cursorBinding = streamOptions.cursorBinding ?? {streamId: null, eventHash: null};
    if (
      (cursorBinding.streamId !== null
        && !/^stream_[0-9a-f]{32}$/u.test(cursorBinding.streamId))
      || (cursorBinding.eventHash !== null
        && !/^[0-9a-f]{64}$/u.test(cursorBinding.eventHash))
      || (cursorBinding.eventHash !== null && cursorBinding.streamId === null)
      || (afterEventId === 0 && cursorBinding.eventHash !== null)
    ) {
      throw new RemoteClientError("event cursor binding is invalid", {
        code: "invalid_event_cursor_binding",
      });
    }
    const remote = currentRemote();
    const url = requestUrl(remote, "/v1/events", {
      project_id: project,
      after: afterEventId,
    });
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = (): void => controller.abort();
    const externalSignals = [options.signal, streamOptions.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    for (const signal of externalSignals) {
      signal.addEventListener("abort", onExternalAbort, {once: true});
    }
    if (externalSignals.some((signal) => signal.aborted)) controller.abort();
    activeStreamControllers.add(controller);
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, eventStreamTimeoutMs);
    try {
      let response = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${options.config.tokenFor(remote)}`,
          "Last-Event-ID": String(afterEventId),
          "User-Agent": userAgent,
          "X-Commons-Event-Binding": "v1",
          ...(cursorBinding.streamId === null
            ? {}
            : {"X-Commons-Event-Stream-ID": cursorBinding.streamId}),
          ...(cursorBinding.eventHash === null
            ? {}
            : {"X-Commons-Event-Hash": cursorBinding.eventHash}),
          "X-Commons-Project": project,
        },
        dispatcher: dispatcherFor(url),
        signal: controller.signal,
        redirect: "error",
      });
      if (response.status === 404) {
        await response.body?.cancel();
        const sessionUrl = requestUrl(remote, "/v1/console/session", {});
        const sessionResponse = await fetch(sessionUrl, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": userAgent,
          },
          body: canonicalJson({token: options.config.tokenForConsole(remote)}),
          dispatcher: dispatcherFor(sessionUrl),
          signal: controller.signal,
          redirect: "error",
        });
        if (!sessionResponse.ok) {
          throw await errorFromHttpResponse(sessionResponse, maxResponseBytes);
        }
        const sessionCookie = cookiePair(sessionResponse);
        await readBoundedJson(sessionResponse, maxResponseBytes);
        const legacyUrl = requestUrl(remote, "/v1/console/events", {
          project_id: project,
          after: afterEventId,
        });
        response = await fetch(legacyUrl, {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            Cookie: sessionCookie,
            "Last-Event-ID": String(afterEventId),
            "User-Agent": userAgent,
            "X-Commons-Project": project,
          },
          dispatcher: dispatcherFor(legacyUrl),
          signal: controller.signal,
          redirect: "error",
        });
      }
      if (!response.ok) {
        throw await errorFromHttpResponse(response, maxResponseBytes);
      }
      if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
        await response.body?.cancel();
        throw new RemoteClientError("Relay event endpoint did not return an event stream", {
          code: "relay_invalid_response",
          remediation: "Check that the remote runs a compatible Commons Relay.",
        });
      }
      if (!response.body) {
        throw new RemoteClientError("Relay event stream has no response body", {
          code: "relay_invalid_response",
        });
      }
      for await (const event of parseRelayEventStream(response.body, {
        signal: controller.signal,
      })) {
        yield event;
      }
      if (timedOut) {
        throw new RemoteClientError(
          `relay event stream timed out after ${eventStreamTimeoutMs}ms`,
          {
            code: "relay_stream_timeout",
            details: {timeout_ms: eventStreamTimeoutMs},
          },
        );
      }
    } catch (error: unknown) {
      if (externalSignals.some((signal) => signal.aborted) || closed) return;
      if (error instanceof RemoteClientError) throw error;
      if (timedOut) {
        throw new RemoteClientError(
          `relay event stream timed out after ${eventStreamTimeoutMs}ms`,
          {
            code: "relay_stream_timeout",
            details: {timeout_ms: eventStreamTimeoutMs},
            cause: error,
          },
        );
      }
      throw new RemoteClientError(`relay event stream failed: ${String(error)}`, {
        code: "relay_connection_failed",
        remediation: "Check the Relay URL, TLS, proxy, and network reachability.",
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      activeStreamControllers.delete(controller);
      for (const signal of externalSignals) signal.removeEventListener("abort", onExternalAbort);
      controller.abort();
    }
  }

  return {
    remoteName,
    resolveProject,
    request,
    health,
    status,
    registerAgent,
    listAgents,
    heartbeatAgent,
    sendMessage,
    inbox,
    getMessage,
    ackMessage,
    acquireLease,
    listLeases,
    renewLease,
    releaseLease,
    createTask,
    updateTask,
    listTasks,
    getTask,
    validateEventCursor,
    streamEvents,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const controller of activeStreamControllers) controller.abort();
      await Promise.all([
        directDispatcher.close(),
        ...(remoteDispatcher === undefined ? [] : [remoteDispatcher.close()]),
      ]);
    },
  };
}
