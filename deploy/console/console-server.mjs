import {createReadStream} from "node:fs";
import {stat} from "node:fs/promises";
import {createServer, request as httpRequest} from "node:http";
import {request as httpsRequest} from "node:https";
import {extname, relative, resolve, sep} from "node:path";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const UNTRUSTED_PROXY_IDENTITY_HEADERS = new Set([
  "cf-connecting-ip",
  "client-ip",
  "fastly-client-ip",
  "forwarded",
  "true-client-ip",
  "via",
  "x-client-ip",
  "x-cluster-client-ip",
  "x-envoy-external-address",
  "x-real-ip",
]);

const CONTENT_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

const STATIC_SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "base-uri 'self'",
    "connect-src 'self'",
    "font-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "img-src 'self' data: blob:",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
  ].join("; "),
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function integerEnvironment(name, fallback, minimum, maximum) {
  const raw = process.env[name] ?? String(fallback);
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function relayOrigin() {
  const value = process.env.COMMONS_RELAY_ORIGIN ?? "http://relay:8766";
  const origin = new URL(value);
  if (
    (origin.protocol !== "http:" && origin.protocol !== "https:")
    || origin.username
    || origin.password
    || origin.pathname !== "/"
    || origin.search
    || origin.hash
  ) {
    throw new Error("COMMONS_RELAY_ORIGIN must be an HTTP(S) origin without credentials or a path");
  }
  return origin;
}

function sendJson(response, statusCode, payload) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`);
  response.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Length": String(body.length),
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function connectionHeaderNames(headers) {
  const values = Array.isArray(headers.connection) ? headers.connection : [headers.connection ?? ""];
  return new Set(
    values
      .flatMap((value) => value.split(","))
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
}

function trustedClientAddress(request) {
  const address = request.socket.remoteAddress;
  if (!address) return null;
  return address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
}

function consolePublicOrigin(port) {
  const value = process.env.COMMONS_CONSOLE_PUBLIC_ORIGIN || `http://127.0.0.1:${port}`;
  const origin = new URL(value);
  if (
    (origin.protocol !== "http:" && origin.protocol !== "https:")
    || origin.username
    || origin.password
    || origin.pathname !== "/"
    || origin.search
    || origin.hash
  ) {
    throw new Error("COMMONS_CONSOLE_PUBLIC_ORIGIN must be an HTTP(S) origin without credentials or a path");
  }
  return origin;
}

function proxyHeaders(request, publicOrigin) {
  const connectionHeaders = connectionHeaderNames(request.headers);
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const normalized = name.toLowerCase();
    if (
      value === undefined
      || HOP_BY_HOP_HEADERS.has(normalized)
      || connectionHeaders.has(normalized)
      || normalized.startsWith("x-forwarded-")
      || UNTRUSTED_PROXY_IDENTITY_HEADERS.has(normalized)
    ) {
      continue;
    }
    headers[name] = value;
  }
  const protocol = publicOrigin.protocol.slice(0, -1);
  const clientAddress = trustedClientAddress(request);
  headers.host = publicOrigin.host;
  headers["x-forwarded-host"] = publicOrigin.host;
  headers["x-forwarded-port"] = publicOrigin.port || (protocol === "https" ? "443" : "80");
  headers["x-forwarded-proto"] = protocol;
  headers.via = "1.1 commons-console";
  if (clientAddress) {
    headers["x-forwarded-for"] = clientAddress;
    headers["x-real-ip"] = clientAddress;
  }
  return headers;
}

function copyProxyResponseHeaders(headers) {
  const connectionHeaders = connectionHeaderNames(headers);
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP_HEADERS.has(normalized) || connectionHeaders.has(normalized)) {
      continue;
    }
    result[name] = value;
  }
  result["x-content-type-options"] = "nosniff";
  return result;
}

function safeStaticPath(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || !decoded.startsWith("/app/")) return null;
  const requested = decoded.slice("/app/".length) || "index.html";
  const candidate = resolve(root, requested);
  const relation = relative(root, candidate);
  if (relation === ".." || relation.startsWith(`..${sep}`)) return null;
  return candidate;
}

async function readableFile(path) {
  try {
    const metadata = await stat(path);
    return metadata.isFile() ? metadata : null;
  } catch {
    return null;
  }
}

async function serveStatic(request, response, root, pathname) {
  let path = safeStaticPath(root, pathname);
  if (!path) return false;
  let metadata = await readableFile(path);
  if (!metadata && !extname(path)) {
    path = resolve(root, "index.html");
    metadata = await readableFile(path);
  }
  if (!metadata) return false;

  const isIndex = path === resolve(root, "index.html");
  response.writeHead(200, {
    ...STATIC_SECURITY_HEADERS,
    "Cache-Control": isIndex
      ? "no-store"
      : pathname.startsWith("/app/assets/")
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600",
    "Content-Length": String(metadata.size),
    "Content-Type": CONTENT_TYPES.get(extname(path).toLowerCase()) ?? "application/octet-stream",
  });
  if (request.method === "HEAD") response.end();
  else createReadStream(path).pipe(response);
  return true;
}

const staticRoot = resolve(process.env.COMMONS_CONSOLE_ROOT ?? "/srv/console");
const host = process.env.COMMONS_CONSOLE_HOST ?? "0.0.0.0";
const port = integerEnvironment("COMMONS_CONSOLE_PORT", 8080, 0, 65_535);
const readinessTimeoutMs = integerEnvironment("COMMONS_READY_TIMEOUT_MS", 2_000, 100, 30_000);
const upstreamOrigin = relayOrigin();
const publicOrigin = consolePublicOrigin(port);
const upstreamRequests = new Set();
let shuttingDown = false;

async function relayReady() {
  try {
    const response = await fetch(new URL("/ready", upstreamOrigin), {
      headers: {Accept: "application/json"},
      signal: AbortSignal.timeout(readinessTimeoutMs),
    });
    if (!response.ok) return false;
    const payload = await response.json();
    return payload?.ok === true && payload?.ready === true;
  } catch {
    return false;
  }
}

function proxy(request, response) {
  const incoming = new URL(request.url ?? "/", "http://console.invalid");
  const target = new URL(`${incoming.pathname}${incoming.search}`, upstreamOrigin);
  const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
  const upstream = transport(target, {
    method: request.method,
    headers: proxyHeaders(request, publicOrigin),
  });
  upstreamRequests.add(upstream);
  upstream.once("close", () => upstreamRequests.delete(upstream));
  upstream.once("error", () => {
    if (!response.headersSent) {
      sendJson(response, shuttingDown ? 503 : 502, {
        ok: false,
        error: shuttingDown ? "console shutting down" : "Relay unavailable",
      });
    } else {
      response.destroy();
    }
  });
  upstream.once("response", (upstreamResponse) => {
    response.writeHead(
      upstreamResponse.statusCode ?? 502,
      copyProxyResponseHeaders(upstreamResponse.headers),
    );
    upstreamResponse.pipe(response);
  });
  request.pipe(upstream);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://console.invalid");
    if (request.method !== "GET" && request.method !== "HEAD" && !url.pathname.startsWith("/v1/")) {
      sendJson(response, 405, {ok: false, error: "method not allowed"});
      return;
    }
    if (url.pathname === "/healthz") {
      sendJson(response, 200, {ok: true, service: "commons-console"});
      return;
    }
    if (url.pathname === "/readyz") {
      const ready = await relayReady();
      sendJson(response, ready ? 200 : 503, {
        ok: ready,
        ready,
        service: "commons-console",
        ...(ready ? {} : {reason: "relay_unavailable"}),
      });
      return;
    }
    if (url.pathname.startsWith("/v1/")) {
      proxy(request, response);
      return;
    }
    if (url.pathname === "/") {
      response.writeHead(302, {Location: "/app/", "Cache-Control": "no-store"});
      response.end();
      return;
    }
    if (await serveStatic(request, response, staticRoot, url.pathname)) return;
    sendJson(response, 404, {ok: false, error: "not found"});
  } catch {
    if (!response.headersSent) sendJson(response, 500, {ok: false, error: "internal error"});
    else response.destroy();
  }
});

server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;

server.on("clientError", (_error, socket) => {
  socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
});

server.listen(port, host, () => {
  const address = server.address();
  const listeningPort = typeof address === "object" && address ? address.port : port;
  process.stdout.write(
    `${JSON.stringify({ok: true, service: "commons-console", host, port: listeningPort})}\n`,
  );
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const request of upstreamRequests) request.destroy();
  const closed = new Promise((resolveClose) => server.close(resolveClose));
  const forced = new Promise((resolveForce) => {
    const timeout = setTimeout(() => {
      server.closeAllConnections();
      resolveForce();
    }, 5_000);
    timeout.unref();
  });
  await Promise.race([closed, forced]);
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
