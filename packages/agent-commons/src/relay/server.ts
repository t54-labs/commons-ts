import {timingSafeEqual} from "node:crypto";
import type {AddressInfo} from "node:net";
import Fastify from "fastify";
import type {FastifyError, FastifyInstance, FastifyReply, FastifyRequest} from "fastify";
import type {CommonsPaths} from "../config/index.js";
import {RelayError} from "../contracts/index.js";
import {openRelayStore} from "../storage/index.js";
import type {RelayAgentPayload, RelayStore} from "../storage/index.js";
import {RelayObjectBodySchema, RelayProjectQuerySchema} from "./contracts.js";

const MAX_REQUEST_BODY_BYTES = 1_048_576;

export interface CreateRelayServerOptions {
  paths: CommonsPaths;
  token: string;
  databasePath?: string;
  store?: RelayStore;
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
  return (Array.isArray(value) ? (value[0] ?? "") : (value ?? "")).trim();
}

function reconcileProjectContext(primary: unknown, header: string): string {
  const bodyOrQuery = String(primary ?? "").trim();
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

function configureErrors(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof RelayError) {
      void reply.code(error.statusCode).send(errorPayload(error));
      return;
    }
    if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      const length = contentLength(request);
      const relayError = new RelayError("request body exceeds the Relay limit", {
        code: "request_body_too_large",
        statusCode: 413,
        details: {
          max_bytes: MAX_REQUEST_BODY_BYTES,
          ...(length === null ? {} : {content_length: length}),
        },
        remediation: "Send a smaller coordination payload or store large evidence outside Commons.",
      });
      void reply.code(413).send(errorPayload(relayError));
      return;
    }
    if (error.code === "FST_ERR_CTP_INVALID_JSON_BODY") {
      const relayError = new RelayError(`invalid json: ${error.message}`);
      void reply.code(400).send(errorPayload(relayError));
      return;
    }
    if (error.validation) {
      const relayError = new RelayError("json body must be an object");
      void reply.code(400).send(errorPayload(relayError));
      return;
    }
    request.log.error({err: error}, "Unhandled Relay request failure");
    void reply.code(500).send({
      error: "internal relay error",
      error_code: "relay_internal_error",
      error_source: "commons-relay",
    });
  });
}

export function createRelayServer(options: CreateRelayServerOptions): RelayServer {
  if (!options.token) throw new RelayError("COMMONS_RELAY_TOKEN is required");
  const store =
    options.store ??
    openRelayStore({
      paths: options.paths,
      ...(options.databasePath === undefined ? {} : {databasePath: options.databasePath}),
    });
  const ownsStore = options.store === undefined;
  const app = Fastify({
    logger: false,
    bodyLimit: MAX_REQUEST_BODY_BYTES,
    requestTimeout: 15_000,
    connectionTimeout: 15_000,
  });
  let closed = false;

  function requireAuth(request: FastifyRequest): void {
    if (secureEqual(bearerToken(request), options.token)) return;
    throw new RelayError("unauthorized", {
      code: "relay_unauthorized",
      statusCode: 401,
      remediation: "Provide the relay bearer token configured for this Commons remote.",
    });
  }

  app.addHook("onSend", async (_request, reply) => {
    void reply.header("Cache-Control", "no-store");
    void reply.header("X-Content-Type-Options", "nosniff");
  });
  configureErrors(app);

  app.get("/health", async () => ({ok: true, service: "commons-relay"}));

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

  app.post(
    "/v1/agents/register",
    {schema: {body: RelayObjectBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as RelayAgentPayload)};
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      return store.registerAgent(body);
    },
  );

  app.post(
    "/v1/agents/heartbeat",
    {schema: {body: RelayObjectBodySchema}},
    async (request) => {
      requireAuth(request);
      const body = {...(request.body as RelayAgentPayload)};
      body["project_id"] = reconcileProjectContext(body["project_id"], projectHeader(request));
      return store.heartbeatAgent(body);
    },
  );

  app.setNotFoundHandler(async (request, reply: FastifyReply) => {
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
      return {host: address.address, port: address.port, url: `http://${urlHost}:${address.port}`};
    },
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await app.close();
      } finally {
        if (ownsStore) store.close();
      }
    },
  };
}
