#!/usr/bin/env node
import {readFileSync} from "node:fs";
import {request as httpRequest} from "node:http";
import {createServer, request as httpsRequest} from "node:https";

const host = "127.0.0.1";
const untrustedProxyIdentityHeaders = new Set([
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

function configuredPort(name) {
  const port = Number(process.env[name]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${name} is invalid`);
  }
  return port;
}

function configuredPath(name) {
  const path = process.env[name];
  if (!path) throw new Error(`${name} is required`);
  return path;
}

function tlsClientConfiguration() {
  return {
    ca: readFileSync(configuredPath("COMMONS_TLS_CA_FILE")),
    host,
    port: configuredPort("COMMONS_TLS_PROXY_PORT"),
    rejectUnauthorized: true,
  };
}

function requestTls(configuration, {body, headers = {}, method, path}) {
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest({
      ...configuration,
      headers,
      method,
      path,
    }, (response) => {
      let responseBody = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        responseBody += chunk;
      });
      response.once("aborted", () => reject(new Error(`${path} response was aborted`)));
      response.once("error", reject);
      response.once("end", () => resolve({
        body: responseBody,
        headers: response.headers,
        statusCode: response.statusCode,
      }));
    });
    outgoing.setTimeout(10_000, () => outgoing.destroy(new Error(`${path} timed out`)));
    outgoing.once("error", reject);
    if (body) outgoing.write(body);
    outgoing.end();
  });
}

async function requestJsonTls(configuration, options) {
  const response = await requestTls(configuration, options);
  if (
    typeof response.statusCode !== "number"
    || response.statusCode < 200
    || response.statusCode >= 300
  ) {
    throw new Error(`${options.path} failed with ${String(response.statusCode)}`);
  }
  try {
    return JSON.parse(response.body);
  } catch {
    throw new Error(`${options.path} returned invalid JSON`);
  }
}

async function observeConsoleSse(configuration, cookie, afterEventId, projectId, trigger) {
  const path = `/v1/console/events?after=${String(afterEventId)}&project_id=${encodeURIComponent(projectId)}`;
  let outgoing;
  let incoming;
  let timer;
  try {
    await new Promise((resolve, reject) => {
      let buffered = "";
      let expectedMessageId = null;
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const inspect = () => {
        if (
          expectedMessageId !== null
          && buffered.includes("event: activity\n")
          && buffered.includes(expectedMessageId)
        ) finish();
        if (buffered.length > 1024 * 1024) {
          finish(new Error("authenticated TLS Console SSE exceeded its buffer limit"));
        }
      };
      outgoing = httpsRequest({
        ...configuration,
        headers: {Cookie: cookie},
        method: "GET",
        path,
      }, (response) => {
        incoming = response;
        if (
          response.statusCode !== 200
          || !String(response.headers["content-type"] ?? "")
            .startsWith("text/event-stream")
        ) {
          response.resume();
          finish(new Error(`authenticated TLS Console SSE returned ${String(response.statusCode)}`));
          return;
        }
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          buffered += chunk;
          inspect();
        });
        response.once("aborted", () => finish(new Error("authenticated TLS Console SSE was aborted")));
        response.once("error", finish);
        response.once("end", () => finish(new Error("authenticated TLS Console SSE ended before the live message")));
        void trigger().then((messageId) => {
          expectedMessageId = messageId;
          inspect();
        }, finish);
      });
      outgoing.once("error", finish);
      outgoing.end();
      timer = setTimeout(
        () => finish(new Error("authenticated TLS Console SSE timed out")),
        15_000,
      );
    });
  } finally {
    incoming?.destroy();
    outgoing?.destroy();
  }
}

async function waitReady() {
  const configuration = tlsClientConfiguration();
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const response = await requestTls(configuration, {method: "GET", path: "/readyz"});
      if (response.statusCode !== 200) {
        throw new Error(`TLS proxy returned ${response.statusCode}`);
      }
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

function cookieAttributes(setCookie) {
  const [cookie, ...parts] = setCookie.split(";").map((part) => part.trim());
  return {
    attributes: new Map(parts.map((part) => {
      const separator = part.indexOf("=");
      return separator < 0
        ? [part.toLowerCase(), ""]
        : [part.slice(0, separator).toLowerCase(), part.slice(separator + 1)];
    })),
    cookie,
  };
}

async function verifyConsoleSession() {
  const configuration = tlsClientConfiguration();
  const token = readFileSync(configuredPath("COMMONS_CONSOLE_TOKEN_FILE"), "utf8").trim();
  if (!token) throw new Error("COMMONS_CONSOLE_TOKEN_FILE is empty");
  const relayToken = readFileSync(configuredPath("COMMONS_RELAY_TOKEN_FILE"), "utf8").trim();
  if (!relayToken) throw new Error("COMMONS_RELAY_TOKEN_FILE is empty");

  const body = JSON.stringify({token});
  const login = await requestTls(configuration, {
    body,
    headers: {
      "Content-Length": String(Buffer.byteLength(body)),
      "Content-Type": "application/json",
    },
    method: "POST",
    path: "/v1/console/session",
  });
  if (login.statusCode !== 200) {
    throw new Error(`TLS Console login failed with ${login.statusCode}`);
  }
  const setCookies = login.headers["set-cookie"];
  if (!Array.isArray(setCookies) || setCookies.length !== 1) {
    throw new Error("TLS Console login did not return exactly one session cookie");
  }
  const {attributes, cookie} = cookieAttributes(setCookies[0]);
  if (!cookie.startsWith("commons_console_session=") || cookie.endsWith("=")) {
    throw new Error("TLS Console login returned an invalid session cookie");
  }
  if (
    attributes.get("path") !== "/"
    || !attributes.has("httponly")
    || !attributes.has("secure")
    || attributes.get("samesite")?.toLowerCase() !== "strict"
  ) {
    throw new Error("TLS Console session cookie is missing required safety attributes");
  }
  const maxAge = Number(attributes.get("max-age"));
  if (!Number.isSafeInteger(maxAge) || maxAge <= 0) {
    throw new Error("TLS Console session cookie has an invalid lifetime");
  }

  const overview = await requestTls(configuration, {
    headers: {Cookie: cookie},
    method: "GET",
    path: "/v1/console/overview",
  });
  if (overview.statusCode !== 200) {
    throw new Error(`authenticated TLS Console request failed with ${overview.statusCode}`);
  }
  const payload = JSON.parse(overview.body);
  if (payload.workspace?.id !== process.env.COMMONS_WORKSPACE_ID) {
    throw new Error("authenticated TLS Console request returned the wrong workspace");
  }
  if (!Number.isSafeInteger(payload.latest_event_id) || payload.latest_event_id < 0) {
    throw new Error("authenticated TLS Console overview omitted its event cursor");
  }
  const projectId = payload.workspace.id;
  const relayHeaders = {
    Authorization: `Bearer ${relayToken}`,
    "Content-Type": "application/json",
    "X-Commons-Project": projectId,
  };
  await observeConsoleSse(
    configuration,
    cookie,
    payload.latest_event_id,
    projectId,
    async () => {
      const agent = await requestJsonTls(configuration, {
        body: JSON.stringify({
          runtime: "codex",
          user_name: "Smoke",
          handle: "smoke-tls-console-sse",
        }),
        headers: relayHeaders,
        method: "POST",
        path: "/v1/agents/register",
      });
      if (typeof agent.agent_id !== "string" || !agent.agent_id) {
        throw new Error("TLS SSE trigger registration omitted its Agent ID");
      }
      const message = await requestJsonTls(configuration, {
        body: JSON.stringify({
          sender_agent_id: agent.agent_id,
          recipient: "broadcast",
          message_type: "status",
          body: "tls-console-sse-live-marker",
        }),
        headers: relayHeaders,
        method: "POST",
        path: "/v1/messages",
      });
      if (typeof message.message_id !== "string" || !message.message_id) {
        throw new Error("TLS SSE trigger message omitted its message ID");
      }
      return message.message_id;
    },
  );
  process.stdout.write(`${JSON.stringify({
    ok: true,
    secure_console_cookie_session: true,
    tls_console_sse_activity: true,
    tls_console_sse_message: true,
  })}\n`);
}

function serve({ephemeralPort = false} = {}) {
  const listenPort = ephemeralPort ? 0 : configuredPort("COMMONS_TLS_PROXY_PORT");
  const upstreamPort = configuredPort("COMMONS_CONSOLE_PORT");
  const certificatePath = configuredPath("COMMONS_TLS_CERT_FILE");
  const keyPath = configuredPath("COMMONS_TLS_KEY_FILE");
  let boundPort = listenPort;
  const server = createServer({
    cert: readFileSync(certificatePath),
    key: readFileSync(keyPath),
  }, (incoming, outgoing) => {
    const headers = {...incoming.headers};
    const connectionHeaders = new Set(
      String(incoming.headers.connection ?? "")
        .split(",")
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean),
    );
    for (const name of Object.keys(headers)) {
      const normalized = name.toLowerCase();
      if (
        normalized === "connection"
        || normalized === "proxy-connection"
        || normalized.startsWith("x-forwarded-")
        || connectionHeaders.has(normalized)
        || untrustedProxyIdentityHeaders.has(normalized)
      ) {
        delete headers[name];
      }
    }
    headers.host = `${host}:${String(upstreamPort)}`;
    headers["x-forwarded-for"] = host;
    headers["x-forwarded-host"] = incoming.headers.host ?? `${host}:${String(boundPort)}`;
    headers["x-forwarded-port"] = String(boundPort);
    headers["x-forwarded-proto"] = "https";
    headers.via = "1.1 commons-tls-smoke";
    const upstream = httpRequest({
      headers,
      host,
      method: incoming.method,
      path: incoming.url,
      port: upstreamPort,
    }, (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    const closeUpstream = () => upstream.destroy();
    incoming.once("aborted", closeUpstream);
    outgoing.once("close", closeUpstream);
    upstream.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let shuttingDown = false;
    const removeListeners = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      server.off("error", fail);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      removeListeners();
      if (error) reject(error);
      else resolve();
    };
    const fail = (error) => finish(error);
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        server.close((error) => {
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") finish(error);
          else finish();
        });
      } catch (error) {
        if (error?.code === "ERR_SERVER_NOT_RUNNING") finish();
        else finish(error);
      }
    };

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    server.on("error", fail);
    server.listen(listenPort, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        fail(new Error("TLS smoke proxy did not bind a TCP port"));
        return;
      }
      boundPort = address.port;
      process.stdout.write(`${JSON.stringify({ok: true, host, port: address.port})}\n`);
    });
  });
}

async function main() {
  const command = process.argv[2];
  const commands = new Set([
    "serve",
    "serve-ephemeral",
    "wait-ready",
    "verify-console-session",
  ]);
  if (process.argv.length !== 3 || !commands.has(command)) {
    throw new Error(
      "usage: tls-smoke-proxy.mjs <serve|serve-ephemeral|wait-ready|verify-console-session>",
    );
  }
  if (command === "serve") {
    await serve();
  } else if (command === "serve-ephemeral") {
    // Tests use port zero to avoid the bind-close race in free-port discovery.
    await serve({ephemeralPort: true});
  } else if (command === "wait-ready") {
    await waitReady();
  } else {
    await verifyConsoleSession();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
