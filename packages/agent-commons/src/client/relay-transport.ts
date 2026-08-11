import {Agent, EnvHttpProxyAgent, fetch as undiciFetch} from "undici";
import type {Dispatcher} from "undici";
import type {RemoteDefinition} from "../config/index.js";
import {RemoteClientError} from "../contracts/index.js";
import {normalizeRegisteredRuntime} from "../runtime/index.js";
import type {CreateRelayClientOptions, RelayRequestOptions} from "./relay-client-types.js";
import {
  delay,
  errorFromHttpResponse,
  isLoopback,
  projectMismatch,
  proxyValue,
  readBoundedJson,
  requestUrl,
  serializePayload,
} from "./relay-http.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1_048_576;
const DEFAULT_RETRY_DELAYS_MS = [100, 300] as const;

interface PreparedRequest {
  method: RelayRequestOptions["method"];
  url: URL;
  headers: Record<string, string>;
  body: string | undefined;
  retry: boolean;
}

function prepareRequest(
  remote: RemoteDefinition,
  options: RelayRequestOptions,
  userAgent: string,
  authorization: () => string,
): PreparedRequest {
  const method = options.method;
  let payload = options.payload === undefined ? undefined : {...options.payload};
  const query = {...options.query};
  const headers: Record<string, string> = {Accept: "application/json", "User-Agent": userAgent};
  if (options.project) {
    const project = options.project;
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
  const url = requestUrl(remote, options.path, query);
  if (method === "POST" && url.pathname.replace(/\/+$/u, "").endsWith("/v1/agents/register")) {
    payload ??= {};
    payload["runtime"] = normalizeRegisteredRuntime(payload["runtime"]);
  }
  if (options.requireAuth ?? true) headers["Authorization"] = authorization();
  const body = payload === undefined ? undefined : serializePayload(payload);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return {
    method,
    url,
    headers,
    body,
    retry: options.retry ?? (method === "GET" || method === "HEAD"),
  };
}

function requestFailure(
  error: unknown,
  externallyAborted: boolean,
  timedOut: boolean,
  timeoutMs: number,
): RemoteClientError {
  if (externallyAborted) {
    return new RemoteClientError("relay request was cancelled", {
      code: "relay_request_cancelled",
      cause: error,
    });
  }
  if (timedOut) {
    return new RemoteClientError(`relay request timed out after ${timeoutMs}ms`, {
      code: "relay_timeout",
      details: {timeout_ms: timeoutMs},
      remediation: "Check Relay reachability or increase the configured client timeout.",
      cause: error,
    });
  }
  return new RemoteClientError(`relay connection failed: ${String(error)}`, {
    code: "relay_connection_failed",
    remediation: "Check the relay URL, DNS, TLS, proxy, and network reachability.",
    cause: error,
  });
}

export interface RelayTransport {
  readonly remoteName: string;
  readonly userAgent: string;
  readonly maxResponseBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly fetch: typeof undiciFetch;
  currentRemote(): RemoteDefinition;
  resolveProject(project?: string): string;
  request<T = unknown>(options: RelayRequestOptions): Promise<T>;
  dispatcherFor(url: URL): Dispatcher;
  authorizationFor(remote: RemoteDefinition): string;
  consoleTokenFor(remote: RemoteDefinition): string;
  isClosed(): boolean;
  close(): Promise<void>;
}

export function createRelayTransport(options: CreateRelayClientOptions): RelayTransport {
  const remoteName = options.remote ?? "default";
  const environment = options.environment ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
    const prepared = prepareRequest(
      remote,
      requestOptions,
      userAgent,
      () => authorizationFor(remote),
    );
    const dispatcher = dispatcherFor(prepared.url);

    for (let attempt = 0; ; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const requestSignal = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
      try {
        const response = await fetch(prepared.url, {
          method: prepared.method,
          headers: prepared.headers,
          ...(prepared.body === undefined ? {} : {body: prepared.body}),
          dispatcher,
          signal: requestSignal,
          redirect: "error",
        });
        if (
          [502, 503, 504].includes(response.status) &&
          prepared.retry &&
          attempt < retryDelaysMs.length
        ) {
          await response.body?.cancel();
          clearTimeout(timer);
          await retrySleep(retryDelaysMs[attempt] ?? 0);
          continue;
        }
        if (!response.ok) throw await errorFromHttpResponse(response, maxResponseBytes);
        return (await readBoundedJson(response, maxResponseBytes)) as T;
      } catch (error: unknown) {
        if (error instanceof RemoteClientError) throw error;
        const failure = requestFailure(
          error,
          Boolean(options.signal?.aborted),
          controller.signal.aborted,
          timeoutMs,
        );
        if (!prepared.retry || attempt >= retryDelaysMs.length || options.signal?.aborted) {
          throw failure;
        }
        clearTimeout(timer);
        await retrySleep(retryDelaysMs[attempt] ?? 0);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  function authorizationFor(remote: RemoteDefinition): string {
    return `Bearer ${options.config.tokenFor(remote)}`;
  }

  function consoleTokenFor(remote: RemoteDefinition): string {
    return options.config.tokenForConsole(remote);
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    await Promise.all([
      directDispatcher.close(),
      ...(remoteDispatcher === undefined ? [] : [remoteDispatcher.close()]),
    ]);
  }

  return {
    remoteName,
    userAgent,
    maxResponseBytes,
    signal: options.signal,
    fetch,
    currentRemote,
    resolveProject,
    request,
    dispatcherFor,
    authorizationFor,
    consoleTokenFor,
    isClosed: () => closed,
    close,
  };
}
