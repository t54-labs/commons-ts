import {randomUUID, timingSafeEqual} from "node:crypto";
import type {ServerResponse} from "node:http";
import type {AddressInfo} from "node:net";
import {performance} from "node:perf_hooks";
import Fastify from "fastify";
import type {FastifyError, FastifyInstance, FastifyReply, FastifyRequest} from "fastify";
import type {CommonsPaths} from "../config/index.js";
import {ConsoleLoginRequestSchema, RelayDenied, RelayError} from "../contracts/index.js";
import type {ConsoleWorkspace, RelayLeasePayload} from "../contracts/index.js";
import {canonicalJson} from "../core/index.js";
import {trimProjectId} from "../core/project.js";
import {openRelayStore} from "../storage/index.js";
import type {RelayAgentPayload, RelayStore} from "../storage/index.js";
import {
  RelayLeaseAcquireBodySchema,
  RelayLeaseReleaseBodySchema,
  RelayLeaseRenewBodySchema,
  RelayObjectBodySchema,
  RelayProjectQuerySchema,
} from "./contracts.js";
import {
  createRelayOperationalObserver,
  type RelayDatabaseOperation,
  type RelayOperationalLogSink,
} from "./operational-observability.js";
import {
  CONSOLE_COOKIE_NAME,
  CONSOLE_SESSION_TTL_SECONDS,
  consoleSessionCookie,
  cookieValue,
  encodeConsoleSession,
  verifyConsoleSession,
} from "./console-session.js";

const MAX_REQUEST_BODY_BYTES = 1_048_576;
const MAX_QUERY_LIMIT = 10_000;

export interface CreateRelayServerOptions {
  paths: CommonsPaths;
  token: string;
  consoleToken?: string;
  workspaceId?: string;
  workspaceName?: string;
  databasePath?: string;
  store?: RelayStore;
  eventPollIntervalMs?: number;
  eventStreamLifetimeMs?: number;
  eventBatchSize?: number;
  backupMaxAgeSeconds?: number;
  operationalLog?: RelayOperationalLogSink;
}

export interface RelayListenOptions {
  host?: string;
  port?: number;
}

export interface RelayAddress {
  host: string;
  port: number;
  url: string;
}

export interface RelayServer {
  listen(options?: RelayListenOptions): Promise<RelayAddress>;
  close(): Promise<void>;
}

function secureEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function bearerToken(request: FastifyRequest): string {
  const authorization = request.headers.authorization ?? "";
  return authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
}

function projectHeader(request: FastifyRequest): string {
  const value = request.headers["x-commons-project"];
  return trimProjectId(Array.isArray(value) ? (value[0] ?? "") : (value ?? ""));
}

function optionalHeader(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  const normalized = (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
  return normalized || null;
}

function eventCursorBinding(
  request: FastifyRequest,
  query: Record<string, unknown>,
): {
  requested: boolean;
  streamId: string | null;
  eventHash: string | null;
} {
  function reconcileBindingValue(queryKey: string, headerName: string): string | null {
    const fromQuery = query[queryKey] === undefined ? null : String(query[queryKey]).trim() || null;
    const fromHeader = optionalHeader(request, headerName);
    if (fromQuery !== null && fromHeader !== null && fromQuery !== fromHeader) {
      throw new RelayError("event cursor binding mismatch", {
        code: "invalid_event_cursor_binding",
      });
    }
    return fromQuery ?? fromHeader;
  }
  const version = reconcileBindingValue("binding", "x-commons-event-binding");
  const streamId = reconcileBindingValue("stream_id", "x-commons-event-stream-id");
  const eventHash = reconcileBindingValue("event_hash", "x-commons-event-hash");
  if (version === null && streamId === null && eventHash === null) {
    return {requested: false, streamId: null, eventHash: null};
  }
  if (version !== "v1") {
    throw new RelayError("unsupported event cursor binding", {
      code: "invalid_event_cursor_binding",
      remediation: "Upgrade the Commons client or omit unsupported cursor-binding headers.",
    });
  }
  return {requested: true, streamId, eventHash};
}

function reconcileProjectContext(primary: unknown, header: string): string {
  const bodyOrQuery = trimProjectId(String(primary ?? ""));
  if (bodyOrQuery && header && bodyOrQuery !== header) {
    throw new RelayError("project context mismatch", {
      code: "project_context_mismatch",
      details: {project_id: bodyOrQuery, header_project: header},
      remediation: "Use one --project value for the entire command.",
    });
  }
  const project = bodyOrQuery || header;
  if (!project) {
    throw new RelayError("project context is required", {
      code: "project_context_required",
      remediation: "Pass --project <project> or configure a default project on the remote.",
    });
  }
  return project;
}

function errorPayload(error: RelayError): Record<string, unknown> {
  return {
    error: error.message,
    error_code: error.code,
    error_source: "commons-relay",
    ...(Object.keys(error.details).length === 0 ? {} : {details: error.details}),
    ...(error.remediation === undefined ? {} : {remediation: error.remediation}),
  };
}

function contentLength(request: FastifyRequest): number | null {
  const raw = request.headers["content-length"];
  const value = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function requestBodyTooLargeError(request: FastifyRequest): RelayError {
  const length = contentLength(request);
  return new RelayError("request body exceeds the Relay limit", {
    code: "request_body_too_large",
    statusCode: 413,
    details: {
      max_bytes: MAX_REQUEST_BODY_BYTES,
      ...(length === null ? {} : {content_length: length}),
    },
    remediation: "Send a smaller coordination payload or store large evidence outside Commons.",
  });
}

function configureJsonBodyParser(app: FastifyInstance): void {
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  // Drain oversized bodies without retaining them so clients can receive the structured 413.
  app.addContentTypeParser("application/json", (request, payload, done) => {
    const declaredLength = contentLength(request);
    let oversized = declaredLength !== null && declaredLength > MAX_REQUEST_BODY_BYTES;
    let receivedBytes = 0;
    let chunks: Buffer[] = [];
    let settled = false;

    function cleanup(): void {
      payload.off("aborted", onAborted);
      payload.off("data", onData);
      payload.off("end", onEnd);
      payload.off("error", onError);
    }

    function finish(error?: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        done(error);
        return;
      }
      if (oversized) {
        done(requestBodyTooLargeError(request));
        return;
      }
      parseJson(request, Buffer.concat(chunks).toString("utf8"), done);
    }

    function onAborted(): void {
      finish(new Error("request body stream aborted"));
    }

    function onData(chunk: Buffer | string): void {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      receivedBytes += buffer.byteLength;
      if (oversized || receivedBytes > MAX_REQUEST_BODY_BYTES) {
        oversized = true;
        chunks = [];
        return;
      }
      chunks.push(buffer);
    }

    function onEnd(): void {
      finish();
    }

    function onError(error: Error): void {
      finish(error);
    }

    payload.on("aborted", onAborted);
    payload.on("data", onData);
    payload.on("end", onEnd);
    payload.on("error", onError);
    payload.resume();
  });
}

function queryValue(
  query: Record<string, unknown>,
  key: string,
  defaultValue?: string,
): string {
  const value = query[key];
  if (value !== null && value !== undefined) return String(value);
  if (defaultValue !== undefined) return defaultValue;
  throw new RelayError(`missing query parameter: ${key}`);
}

function integerQuery(
  query: Record<string, unknown>,
  key: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
): number {
  const raw = queryValue(query, key, String(defaultValue));
  const normalized = raw.trim();
  if (!/^[+-]?\d+$/u.test(normalized)) {
    throw new RelayError(`invalid integer query parameter: ${key}`, {
      code: "invalid_query_parameter",
      details: {parameter: key, value: raw},
      remediation: `Pass --${key} as an integer between ${minimum} and ${maximum}.`,
    });
  }
  const value = Number(normalized);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RelayError(`query parameter out of range: ${key}`, {
      code: "invalid_query_parameter",
      details: {parameter: key, value, minimum, maximum},
      remediation: `Pass --${key} as an integer between ${minimum} and ${maximum}.`,
    });
  }
  return value;
}

function eventCursor(request: FastifyRequest, query: Record<string, unknown>): number {
  const header = request.headers["last-event-id"];
  const raw = String(
    (Array.isArray(header) ? header[0] : header) ?? query["after"] ?? "0",
  ).trim();
  if (!/^\d+$/u.test(raw)) {
    throw new RelayError("invalid event cursor", {
      code: "invalid_event_cursor",
      details: {cursor: raw},
      remediation: "Use the last event id emitted by this Relay.",
    });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RelayError("invalid event cursor", {
      code: "invalid_event_cursor",
      details: {cursor: raw},
      remediation: "Use the last event id emitted by this Relay.",
    });
  }
  return value;
}

async function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(finish, milliseconds);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, {once: true});
  });
}

async function writeStreamChunk(
  response: ServerResponse,
  chunk: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || response.destroyed || response.writableEnded) return;
  if (response.write(chunk)) return;
  await new Promise<void>((resolve) => {
    function finish(): void {
      response.off("drain", finish);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    response.once("drain", finish);
    signal.addEventListener("abort", finish, {once: true});
  });
}

function configureErrors(
  app: FastifyInstance,
  recordErrorCode: (request: FastifyRequest, errorCode: string) => void,
): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof RelayError) {
      recordErrorCode(request, error.code);
      void reply.code(error.statusCode).send(errorPayload(error));
      return;
    }
    if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      const relayError = requestBodyTooLargeError(request);
      recordErrorCode(request, relayError.code);
      void reply.code(413).send(errorPayload(relayError));
      return;
    }
    if (error.code === "FST_ERR_CTP_INVALID_JSON_BODY") {
      const relayError = new RelayError(`invalid json: ${error.message}`);
      recordErrorCode(request, relayError.code);
      void reply.code(400).send(errorPayload(relayError));
      return;
    }
    if (error.validation) {
      const relayError = new RelayError("request does not match the Relay contract", {
        code: "relay_validation_error",
        remediation: "Check required fields, field types, and unsupported properties.",
      });
      recordErrorCode(request, relayError.code);
      void reply.code(400).send(errorPayload(relayError));
      return;
    }
    recordErrorCode(request, "relay_internal_error");
    void reply.code(500).send({
      error: "internal relay error",
      error_code: "relay_internal_error",
      error_source: "commons-relay",
    });
  });
}

export function createRelayServer(options: CreateRelayServerOptions): RelayServer {
  if (!options.token) throw new RelayError("COMMONS_RELAY_TOKEN is required");
  const consoleToken = options.consoleToken ?? options.token;
  if (!consoleToken) throw new RelayError("COMMONS_CONSOLE_TOKEN is required");
  const consoleWorkspace: ConsoleWorkspace = {
    id: options.workspaceId ?? "default",
    name: options.workspaceName ?? "Commons Team",
    relay: "commons-relay",
  };
  const eventPollIntervalMs = options.eventPollIntervalMs ?? 1_000;
  const eventStreamLifetimeMs = options.eventStreamLifetimeMs ?? 25_000;
  const eventBatchSize = options.eventBatchSize ?? 100;
  for (const [name, value, maximum] of [
    ["eventPollIntervalMs", eventPollIntervalMs, 60_000],
    ["eventStreamLifetimeMs", eventStreamLifetimeMs, 300_000],
    ["eventBatchSize", eventBatchSize, 500],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
      throw new RelayError(`${name} must be an integer between 1 and ${maximum}`);
    }
  }
  const store =
    options.store ??
    openRelayStore({
      paths: options.paths,
      ...(options.databasePath === undefined ? {} : {databasePath: options.databasePath}),
      ...(options.backupMaxAgeSeconds === undefined
        ? {}
        : {backupMaxAgeSeconds: options.backupMaxAgeSeconds}),
    });
  const ownsStore = options.store === undefined;
  const observability = createRelayOperationalObserver(options.operationalLog);
  function databaseTransaction<T>(operation: RelayDatabaseOperation, action: () => T): T {
    const startedAt = performance.now();
    try {
      const result = action();
      observability.databaseTransactionCompleted({
        operation,
        outcome: "success",
        durationMilliseconds: performance.now() - startedAt,
      });
      return result;
    } catch (error: unknown) {
      const denied = error instanceof RelayDenied;
      observability.databaseTransactionCompleted({
        operation,
        outcome: denied ? "denied" : "error",
        durationMilliseconds: performance.now() - startedAt,
      });
      if (operation === "lease_acquire" && denied) {
        observability.leaseConflict(
          error.code === "lease_already_held" ? "same_holder" : "other_holder",
        );
      }
      throw error;
    }
  }
  let databaseMutationTail: Promise<void> = Promise.resolve();
  function databaseMutation<T>(
    operation: RelayDatabaseOperation,
    action: () => T,
  ): Promise<T> {
    const pending = databaseMutationTail.then(async () => {
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      return databaseTransaction(operation, action);
    });
    databaseMutationTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
  const app = Fastify({
    logger: false,
    genReqId: () => randomUUID(),
    bodyLimit: MAX_REQUEST_BODY_BYTES,
    requestTimeout: 15_000,
    connectionTimeout: 15_000,
    ajv: {customOptions: {coerceTypes: false}},
  });
  let closed = false;
  const eventStreams = new Set<AbortController>();
  const requestStartedAt = new WeakMap<FastifyRequest, number>();
  const requestErrorCodes = new WeakMap<FastifyRequest, string>();
  const finishedRequests = new WeakSet<FastifyRequest>();

  function finishRequestWithStatus(request: FastifyRequest, statusCode: number): void {
    if (finishedRequests.has(request)) return;
    finishedRequests.add(request);
    const startedAt = requestStartedAt.get(request) ?? performance.now();
    observability.requestCompleted({
      requestId: String(request.id),
      method: request.method,
      route: request.routeOptions.url ?? "unmatched",
      statusCode,
      durationMilliseconds: performance.now() - startedAt,
      ...(requestErrorCodes.has(request)
        ? {errorCode: requestErrorCodes.get(request)!}
        : {}),
    });
  }

  function finishRequest(request: FastifyRequest, reply: FastifyReply): void {
    finishRequestWithStatus(request, reply.statusCode);
  }

  function requireAuth(request: FastifyRequest): void {
    if (secureEqual(bearerToken(request), options.token)) return;
    throw new RelayError("unauthorized", {
      code: "relay_unauthorized",
      statusCode: 401,
      remediation: "Provide the relay bearer token configured for this Commons remote.",
    });
  }

  function requireConsoleAuth(request: FastifyRequest): void {
    const session = cookieValue(request.headers.cookie, CONSOLE_COOKIE_NAME);
    if (verifyConsoleSession(consoleToken, session)) return;
    throw new RelayError("console authentication required", {
      code: "console_unauthorized",
      statusCode: 401,
    });
  }

  function consoleCookieHeader(request: FastifyRequest, value: string, maxAge: number): string {
    const host = request.headers.host;
    const forwarded = request.headers["x-forwarded-proto"];
    return consoleSessionCookie(value, maxAge, {
      ...(host === undefined ? {} : {host}),
      ...(forwarded === undefined
        ? {}
        : {forwardedProto: Array.isArray(forwarded) ? forwarded[0] : forwarded}),
    });
  }

  async function streamActivityEvents(
    request: FastifyRequest,
    reply: FastifyReply,
    loadEvents: (afterEventId: number) => Array<{event_id: number}>,
    initialAfterEventId?: number,
  ): Promise<void> {
    const query = request.query as Record<string, unknown>;
    let afterEventId = initialAfterEventId ?? eventCursor(request, query);
    const controller = new AbortController();
    const response = reply.raw;
    const closeStream = (): void => controller.abort();
    let streamRegistered = false;
    eventStreams.add(controller);
    response.once("close", closeStream);
    reply.hijack();
    response.writeHead(200, {
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      "X-Request-ID": String(request.id),
    });
    response.flushHeaders();
    streamRegistered = true;
    observability.streamOpened(String(request.id));
    const deadline = Date.now() + eventStreamLifetimeMs;
    try {
      while (!controller.signal.aborted && Date.now() < deadline) {
        const events = loadEvents(afterEventId);
        if (events.length > 0) {
          for (const event of events) {
            afterEventId = event.event_id;
            await writeStreamChunk(
              response,
              `id: ${event.event_id}\nevent: activity\ndata: ${canonicalJson(event)}\n\n`,
              controller.signal,
            );
          }
        } else {
          await writeStreamChunk(response, ": keep-alive\n\n", controller.signal);
        }
        await abortableDelay(eventPollIntervalMs, controller.signal);
      }
    } catch (error: unknown) {
      if (!controller.signal.aborted && !response.destroyed) response.destroy(error as Error);
    } finally {
      eventStreams.delete(controller);
      if (streamRegistered) observability.streamClosed(String(request.id));
      response.off("close", closeStream);
      if (!response.destroyed && !response.writableEnded) response.end();
      finishRequest(request, reply);
    }
  }

  app.addHook("onRequest", async (request, reply) => {
    requestStartedAt.set(request, performance.now());
    observability.requestStarted();
    void reply.header("X-Request-ID", String(request.id));
  });
  app.addHook("onSend", async (_request, reply) => {
    void reply.header("Cache-Control", "no-store");
    void reply.header("X-Content-Type-Options", "nosniff");
  });
  app.addHook("onResponse", async (request, reply) => finishRequest(request, reply));
  app.addHook("onRequestAbort", async (request) => {
    requestErrorCodes.set(request, "request_aborted");
    finishRequestWithStatus(request, 499);
  });
  configureJsonBodyParser(app);
  configureErrors(app, (request, errorCode) => requestErrorCodes.set(request, errorCode));

  app.get("/health", async () => ({ok: true, service: "commons-relay"}));

  app.get("/ready", async (_request, reply) => {
    const status = store.operationalStatus();
    if (!status.ready) void reply.code(503);
    return {
      ok: status.ready,
      service: "commons-relay",
      ready: status.ready,
      ...(status.reason === null ? {} : {reason: status.reason}),
    };
  });

  app.post(
    "/v1/console/session",
    {schema: {body: ConsoleLoginRequestSchema}},
    async (request, reply) => {
      const supplied = String((request.body as {token?: unknown}).token ?? "");
      if (!supplied || !secureEqual(supplied, consoleToken)) {
        throw new RelayError("invalid console access token", {
          code: "console_invalid_token",
          statusCode: 401,
        });
      }
      const session = encodeConsoleSession(consoleToken);
      void reply.header(
        "Set-Cookie",
        consoleCookieHeader(request, session, CONSOLE_SESSION_TTL_SECONDS),
      );
      return {ok: true, role: "operator", expires_in: CONSOLE_SESSION_TTL_SECONDS};
    },
  );

  app.get("/v1/console/session", async (request) => {
    requireConsoleAuth(request);
    return {ok: true, role: "operator"};
  });

  app.delete("/v1/console/session", async (request, reply) => {
    void reply.header("Set-Cookie", consoleCookieHeader(request, "", 0));
    return {ok: true};
  });

  app.get("/v1/console/overview", async (request) => {
    requireConsoleAuth(request);
    return store.consoleOverview(consoleWorkspace);
  });

  app.get("/v1/console/projects", async (request) => {
    requireConsoleAuth(request);
    return {projects: store.consoleProjects()};
  });

  app.get("/v1/console/village", async (request) => {
    requireConsoleAuth(request);
    return store.consoleVillage(consoleWorkspace);
  });

  app.get("/v1/console/directory", async (request) => {
    requireConsoleAuth(request);
    return store.consoleDirectory(consoleWorkspace);
  });

  app.get("/v1/console/day", async (request) => {
    requireConsoleAuth(request);
    const query = request.query as Record<string, unknown>;
    const before = integerQuery(query, "before", 0, 0, Number.MAX_SAFE_INTEGER);
    return store.consoleDayActivity(queryValue(query, "date"), {
      ...(query["project_id"] ? {projectId: String(query["project_id"])} : {}),
      limit: integerQuery(query, "limit", 200, 1, 500),
      ...(before > 0 ? {beforeEventId: before} : {}),
    });
  });

  app.get("/v1/console/projects/:projectId", async (request) => {
    requireConsoleAuth(request);
    const params = request.params as {projectId: string};
    return store.consoleProject(params.projectId);
  });

  app.get("/v1/console/projects/:projectId/agents/:agentId", async (request) => {
    requireConsoleAuth(request);
    const params = request.params as {projectId: string; agentId: string};
    const query = request.query as Record<string, unknown>;
    return store.consoleAgentDetail(params.projectId, params.agentId, {
      limit: integerQuery(query, "limit", 20, 1, 100),
      ...(query["cursor"] ? {cursor: String(query["cursor"])} : {}),
    });
  });

  app.get("/v1/console/projects/:projectId/:view", async (request) => {
    requireConsoleAuth(request);
    const params = request.params as {projectId: string; view: string};
    const query = request.query as Record<string, unknown>;
    const projectId = params.projectId;
    const view = params.view;
    if (view === "summary") return store.consoleProjectOverview(projectId);
    const paginated = ["limit", "cursor", "filter", "q"].some((key) => Object.hasOwn(query, key));
    if (view === "agents") {
      if (!paginated) return {project: store.consoleProjectSummary(projectId), agents: store.consoleAgents(projectId)};
      return store.consoleAgentsPage(projectId, {
        limit: integerQuery(query, "limit", 50, 1, 100),
        ...(query["cursor"] ? {cursor: String(query["cursor"])} : {}),
        filter: queryValue(query, "filter", "active"),
        query: queryValue(query, "q", ""),
      });
    }
    if (view === "tasks") {
      if (!paginated) return {project: store.consoleProjectSummary(projectId), tasks: store.consoleTasks(projectId)};
      return store.consoleTasksPage(projectId, {
        limit: integerQuery(query, "limit", 50, 1, 100),
        ...(query["cursor"] ? {cursor: String(query["cursor"])} : {}),
        filter: queryValue(query, "filter", "all"),
        query: queryValue(query, "q", ""),
      });
    }
    if (["messages", "broadcasts", "direct_messages"].includes(view)) {
      const audience =
        view === "broadcasts" ? "broadcast" : view === "direct_messages" ? "direct" : "all";
      if (!paginated) {
        return {
          project: store.consoleProjectSummary(projectId),
          [view]: store.consoleMessages(projectId, 200, audience),
        };
      }
      const page = store.consoleMessagesPage(projectId, audience, {
        limit: integerQuery(query, "limit", 50, 1, 100),
        ...(query["cursor"] ? {cursor: String(query["cursor"])} : {}),
        query: queryValue(query, "q", ""),
      });
      return {project: page.project, [view]: page.broadcasts, page: page.page};
    }
    if (view === "leases") {
      if (!paginated) return {project: store.consoleProjectSummary(projectId), leases: store.consoleLeases(projectId)};
      return store.consoleLeasesPage(projectId, {
        limit: integerQuery(query, "limit", 50, 1, 100),
        ...(query["cursor"] ? {cursor: String(query["cursor"])} : {}),
        filter: queryValue(query, "filter", "all"),
        query: queryValue(query, "q", ""),
      });
    }
    if (view === "activity") {
      return {
        project: store.consoleProjectSummary(projectId),
        activity: store.consoleActivity(
          projectId,
          integerQuery(query, "limit", 80, 1, 100),
        ),
      };
    }
    throw new RelayError(`unknown console project view: ${view}`, {
      code: "not_found",
      statusCode: 404,
    });
  });

  app.get("/v1/console/events", async (request, reply) => {
    requireConsoleAuth(request);
    const query = request.query as Record<string, unknown>;
    const projectId = query["project_id"] ? String(query["project_id"]) : null;
    await streamActivityEvents(request, reply, (afterEventId) =>
      store.consoleEventsAfter(projectId, afterEventId, eventBatchSize),
    );
  });

  app.get("/v1/operations", async (request) => {
    requireAuth(request);
    const status = store.operationalStatus();
    const counters = observability.snapshot();
    return {
      ok: status.ready,
      service: "commons-relay",
      ready: status.ready,
      ...(status.reason === null ? {} : {reason: status.reason}),
      database: status.database,
      migrations: {
        expected_version: status.migrations.expected_version,
        current_version: status.migrations.current_version,
        expected: status.migrations.expected.length,
        applied: status.migrations.applied.length,
        pending: status.migrations.pending,
        uncertain_legacy_broadcast_receipts:
          status.migrations.uncertain_legacy_broadcast_receipts,
      },
      streams: counters.streams,
      requests: counters.requests,
      activity: {
        database_transactions: counters.database_transactions,
        agent_heartbeats: counters.agent_heartbeats,
        lease_conflicts: counters.lease_conflicts,
      },
      backup: status.backup,
    };
  });

  app.get("/metrics", async (request, reply) => {
    requireAuth(request);
    const status = store.operationalStatus();
    void reply.type("text/plain; version=0.0.4; charset=utf-8");
    return observability.prometheus({
      ready: status.ready,
      migrationsPending: status.migrations.pending.length,
      uncertainLegacyBroadcastReceipts:
        status.migrations.uncertain_legacy_broadcast_receipts,
      backup: {
        state: status.backup.state,
        lastSuccessAt: status.backup.last_success_at,
        ageSeconds: status.backup.age_seconds,
        maxAgeSeconds: status.backup.max_age_seconds,
      },
    });
  });

  app.get(
    "/v1/agents",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as {project_id?: string};
      const projectId = reconcileProjectContext(query.project_id, projectHeader(request));
      return store.listAgents(projectId);
    },
  );

  app.get(
    "/v1/status",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as {project_id?: string};
      const projectId = reconcileProjectContext(query.project_id, projectHeader(request));
      return store.status(projectId);
    },
  );

  app.get(
    "/v1/events/checkpoint",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as Record<string, unknown>;
      const projectId = reconcileProjectContext(query["project_id"], projectHeader(request));
      const afterEventId = eventCursor(request, query);
      const binding = eventCursorBinding(request, query);
      if (!binding.requested) {
        throw new RelayError("event cursor binding is required", {
          code: "invalid_event_cursor_binding",
        });
      }
      return store.validateEventCursor(
        projectId,
        afterEventId,
        binding.streamId,
        binding.eventHash,
      );
    },
  );

  app.get(
    "/v1/events",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request, reply) => {
      requireAuth(request);
      const query = request.query as Record<string, unknown>;
      const projectId = reconcileProjectContext(query["project_id"], projectHeader(request));
      const afterEventId = eventCursor(request, query);
      const binding = eventCursorBinding(request, query);
      if (binding.requested) {
        store.validateEventCursor(
          projectId,
          afterEventId,
          binding.streamId,
          binding.eventHash,
        );
      }
      await streamActivityEvents(
        request,
        reply,
        (cursor) => store.eventsAfter(projectId, cursor, eventBatchSize),
        afterEventId,
      );
    },
  );

  app.get(
    "/v1/inbox",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as Record<string, unknown>;
      const projectId = reconcileProjectContext(query["project_id"], projectHeader(request));
      const result = store.fetchInbox(projectId, queryValue(query, "agent_id"), {
        unreadOnly: queryValue(query, "unread_only", "false").toLowerCase() === "true",
        limit: integerQuery(query, "limit", 50, 1, MAX_QUERY_LIMIT),
        ...(query["cursor"] ? {cursor: String(query["cursor"])} : {}),
        ...(query["before"] ? {beforeMessageId: String(query["before"])} : {}),
      });
      return queryValue(query, "envelope", "false").toLowerCase() === "true"
        ? result
        : result.messages;
    },
  );

  app.get(
    "/v1/audit",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as Record<string, unknown>;
      const projectId = reconcileProjectContext(query["project_id"], projectHeader(request));
      return store.consoleActivity(
        projectId,
        integerQuery(query, "limit", 50, 1, 500),
      );
    },
  );

  app.get(
    "/v1/leases",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as Record<string, unknown>;
      const projectId = reconcileProjectContext(query["project_id"], projectHeader(request));
      const activeOnly = queryValue(query, "active", "false").toLowerCase() === "true";
      return store.listLeases(projectId, activeOnly);
    },
  );

  app.get(
    "/v1/messages/:messageId",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as Record<string, unknown>;
      const params = request.params as {messageId: string};
      const projectId = reconcileProjectContext(query["project_id"], projectHeader(request));
      return store.getMessage(projectId, params.messageId, queryValue(query, "agent_id"));
    },
  );

  app.get(
    "/v1/tasks",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as Record<string, unknown>;
      const projectId = reconcileProjectContext(query["project_id"], projectHeader(request));
      return store.listTasks(projectId, {
        ...(query["status"] ? {status: String(query["status"])} : {}),
        ...(query["owner_agent_id"]
          ? {ownerAgentId: String(query["owner_agent_id"])}
          : {}),
        limit: integerQuery(query, "limit", 100, 1, 500),
      });
    },
  );

  app.get(
    "/v1/tasks/:taskId",
    {schema: {querystring: RelayProjectQuerySchema}},
    async (request) => {
      requireAuth(request);
      const query = request.query as Record<string, unknown>;
      const params = request.params as {taskId: string};
      const projectId = reconcileProjectContext(query["project_id"], projectHeader(request));
      return store.getTask(projectId, params.taskId);
    },
  );

  app.post(
    "/v1/agents/register",
    {schema: {body: RelayObjectBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as RelayAgentPayload)};
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      return databaseMutation("agent_register", () => store.registerAgent(body));
    },
  );

  app.post(
    "/v1/agents/heartbeat",
    {schema: {body: RelayObjectBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as RelayAgentPayload)};
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      const presence = await databaseMutation("agent_heartbeat", () => store.heartbeatAgent(body));
      observability.agentHeartbeat(presence.status);
      return presence;
    },
  );

  app.post(
    "/v1/messages",
    {schema: {body: RelayObjectBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as Record<string, unknown>)};
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      return databaseMutation("message_send", () => store.sendMessage(body));
    },
  );

  app.post(
    "/v1/tasks",
    {schema: {body: RelayObjectBodySchema}},
    async (request, reply) => {
      requireAuth(request);
      const body = {...(request.body as Record<string, unknown>)};
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      void reply.code(201);
      return databaseMutation("task_create", () => store.createTask(body));
    },
  );

  app.patch(
    "/v1/tasks/:taskId",
    {schema: {body: RelayObjectBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as Record<string, unknown>)};
      const params = request.params as {taskId: string};
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      return databaseMutation("task_update", () => store.updateTask(params.taskId, body));
    },
  );

  app.post(
    "/v1/leases/acquire",
    {schema: {body: RelayLeaseAcquireBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as RelayLeasePayload)} as Record<string, unknown>;
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      return databaseMutation("lease_acquire", () => store.acquireLease(body));
    },
  );

  app.post(
    "/v1/leases/:leaseId/renew",
    {schema: {body: RelayLeaseRenewBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as RelayLeasePayload)} as Record<string, unknown>;
      const params = request.params as {leaseId: string};
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      return databaseMutation("lease_renew", () => store.renewLease(params.leaseId, body));
    },
  );

  app.post(
    "/v1/leases/:leaseId/release",
    {schema: {body: RelayLeaseReleaseBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as RelayLeasePayload)} as Record<string, unknown>;
      const params = request.params as {leaseId: string};
      const projectId = reconcileProjectContext(body["project_id"], projectHeader(request));
      return databaseMutation("lease_release", () =>
        store.releaseLease(
          params.leaseId,
          typeof body["holder_agent_id"] === "string" ? body["holder_agent_id"] : null,
          projectId,
          body["fencing_epoch"],
        ),
      );
    },
  );

  app.post(
    "/v1/messages/:messageId/ack",
    {schema: {body: RelayObjectBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as Record<string, unknown>)};
      const params = request.params as {messageId: string};
      const projectId = reconcileProjectContext(body["project_id"], projectHeader(request));
      return databaseMutation("message_ack", () =>
        store.ackMessage(
          params.messageId,
          body["agent_id"] === null || body["agent_id"] === undefined
            ? null
            : String(body["agent_id"]),
          projectId,
        ),
      );
    },
  );

  app.setNotFoundHandler(async (request, reply: FastifyReply) => {
    if (request.url.startsWith("/v1/console")) {
      requireConsoleAuth(request);
      await reply.code(404).send({
        error: "not found",
        error_code: "not_found",
        error_source: "commons-relay",
      });
      return;
    }
    if (request.url.startsWith("/v1/")) requireAuth(request);
    await reply.code(404).send({error: "not found"});
  });

  return {
    listen: async (listenOptions = {}) => {
      const host = listenOptions.host ?? "127.0.0.1";
      await app.listen({host, port: listenOptions.port ?? 8766});
      const address = app.server.address() as AddressInfo | null;
      if (!address) throw new RelayError("Relay did not expose a listening address");
      const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
      observability.started(address.address, address.port);
      return {host: address.address, port: address.port, url: `http://${urlHost}:${address.port}`};
    },
    close: async () => {
      if (closed) return;
      closed = true;
      for (const stream of eventStreams) stream.abort();
      try {
        await app.close();
      } finally {
        try {
          if (ownsStore) store.close();
        } finally {
          observability.stopped();
        }
      }
    },
  };
}
