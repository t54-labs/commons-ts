#!/usr/bin/env node
import {readFileSync} from "node:fs";
import {createServer} from "node:https";
import {request as httpRequest} from "node:http";

const host = "127.0.0.1";
const listenPort = Number(process.env.COMMONS_TLS_PROXY_PORT);
const upstreamPort = Number(process.env.COMMONS_CONSOLE_PORT);
const certificatePath = process.env.COMMONS_TLS_CERT_FILE;
const keyPath = process.env.COMMONS_TLS_KEY_FILE;

if (
  !Number.isInteger(listenPort)
  || listenPort < 1
  || listenPort > 65_535
  || !Number.isInteger(upstreamPort)
  || upstreamPort < 1
  || upstreamPort > 65_535
  || !certificatePath
  || !keyPath
) {
  throw new Error("TLS smoke proxy configuration is invalid");
}

const server = createServer({
  cert: readFileSync(certificatePath),
  key: readFileSync(keyPath),
}, (incoming, outgoing) => {
  const headers = {...incoming.headers};
  delete headers.connection;
  delete headers["proxy-connection"];
  delete headers["x-forwarded-for"];
  delete headers["x-forwarded-host"];
  delete headers["x-forwarded-proto"];
  headers.host = `${host}:${String(upstreamPort)}`;
  headers["x-forwarded-for"] = host;
  headers["x-forwarded-host"] = incoming.headers.host ?? `${host}:${String(listenPort)}`;
  headers["x-forwarded-proto"] = "https";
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
  upstream.on("error", () => {
    if (!outgoing.headersSent) outgoing.writeHead(502);
    outgoing.end();
  });
  incoming.pipe(upstream);
});

const shutdown = () => server.close(() => process.exit(0));
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
server.listen(listenPort, host, () => {
  process.stdout.write(`${JSON.stringify({ok: true, host, port: listenPort})}\n`);
});
