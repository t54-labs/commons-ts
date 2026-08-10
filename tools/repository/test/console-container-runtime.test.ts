import {spawn, type ChildProcess} from "node:child_process";
import {createServer, request as httpRequest, type Server} from "node:http";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const temporaryDirectories: string[] = [];
const children: ChildProcess[] = [];
const servers: Server[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-console-container-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture server has no TCP port");
  return address.port;
}

async function startConsole(
  root: string,
  relayPort: number,
  publicOrigin = "https://console.example:9443",
): Promise<{child: ChildProcess; url: string}> {
  const script = resolve(repositoryRoot, "deploy/console/console-server.mjs");
  const child = spawn(process.execPath, [script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      COMMONS_CONSOLE_HOST: "127.0.0.1",
      COMMONS_CONSOLE_PORT: "0",
      COMMONS_CONSOLE_PUBLIC_ORIGIN: publicOrigin,
      COMMONS_CONSOLE_ROOT: root,
      COMMONS_READY_TIMEOUT_MS: "500",
      COMMONS_RELAY_ORIGIN: `http://127.0.0.1:${relayPort}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const line = stdout.split("\n").find(Boolean);
    if (line) {
      const payload = JSON.parse(line) as {port: number};
      return {child, url: `http://127.0.0.1:${payload.port}`};
    }
    if (child.exitCode !== null) throw new Error(`Console exited early: ${stderr}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error(`Console did not become ready: ${stderr}`);
}

async function stopChild(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  const exited = new Promise<number | null>((resolveExit) => {
    child.once("exit", (code) => resolveExit(code));
  });
  child.kill("SIGTERM");
  return Promise.race([
    exited,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error("Console did not stop after SIGTERM")), 7_000),
    ),
  ]);
}

async function rawGet(
  origin: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  body: string;
  headers: Record<string, string | string[] | undefined>;
  statusCode: number | undefined;
}> {
  const url = new URL(origin);
  return new Promise((resolveRequest, reject) => {
    const request = httpRequest({
      host: url.hostname,
      method: "GET",
      path,
      port: url.port,
      headers,
    });
    request.once("error", reject);
    request.once("response", (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.once("end", () => resolveRequest({
        body,
        headers: response.headers,
        statusCode: response.statusCode,
      }));
    });
    request.end();
  });
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe("Console container runtime", () => {
  it("serves static assets, streams the Relay proxy, reports readiness, and stops gracefully", async () => {
    const root = temporaryDirectory();
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "index.html"), "<!doctype html><title>Commons Console</title>");
    writeFileSync(join(root, "assets", "app-abc123.js"), "console.log('fixture');\n");
    const relay = createServer((request, response) => {
      if (request.url === "/ready") {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end('{"ok":true,"service":"commons-relay","ready":true}');
        return;
      }
      if (request.url === "/v1/console/events") {
        response.writeHead(200, {
          "Cache-Control": "no-store",
          "Content-Type": "text/event-stream",
        });
        response.end("event: activity\ndata: {\"event_id\":1}\n\n");
        return;
      }
      if (request.url === "/v1/headers") {
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": "commons_console=fixture; Path=/; HttpOnly",
        });
        response.end(JSON.stringify({
          clientIp: request.headers["client-ip"] ?? null,
          connectingIp: request.headers["cf-connecting-ip"] ?? null,
          forwarded: request.headers.forwarded ?? null,
          forwardedClientCert: request.headers["x-forwarded-client-cert"] ?? null,
          forwardedFor: request.headers["x-forwarded-for"] ?? null,
          host: request.headers.host,
          forwardedHost: request.headers["x-forwarded-host"],
          forwardedPort: request.headers["x-forwarded-port"],
          forwardedProto: request.headers["x-forwarded-proto"],
          realIp: request.headers["x-real-ip"] ?? null,
          via: request.headers.via ?? null,
        }));
        return;
      }
      response.writeHead(404).end();
    });
    const relayPort = await listen(relay);
    const consoleRuntime = await startConsole(root, relayPort);

    const health = await fetch(`${consoleRuntime.url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ok: true, service: "commons-console"});
    const ready = await fetch(`${consoleRuntime.url}/readyz`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ok: true, ready: true, service: "commons-console"});

    const redirect = await fetch(`${consoleRuntime.url}/`, {redirect: "manual"});
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/app/");
    const index = await fetch(`${consoleRuntime.url}/app/projects/fixture`);
    expect(await index.text()).toContain("Commons Console");
    expect(index.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const asset = await fetch(`${consoleRuntime.url}/app/assets/app-abc123.js`);
    expect(asset.headers.get("cache-control")).toContain("immutable");

    const headers = await rawGet(consoleRuntime.url, "/v1/headers", {
      "CF-Connecting-IP": "198.51.100.10",
      "Client-IP": "198.51.100.11",
      Forwarded: "for=198.51.100.12;host=evil.example;proto=https",
      Host: "attacker.example:6553",
      "X-Forwarded-Client-Cert": "By=evil;Hash=evil",
      "X-Forwarded-For": "198.51.100.13, 198.51.100.14",
      "X-Forwarded-Host": "evil.example",
      "X-Forwarded-Port": "443",
      "X-Forwarded-Prefix": "/spoofed",
      "X-Forwarded-Proto": "https",
      "X-Real-IP": "198.51.100.15",
      Via: "1.0 evil-proxy",
    });
    expect(JSON.parse(headers.body)).toEqual({
      clientIp: null,
      connectingIp: null,
      forwarded: null,
      forwardedClientCert: null,
      forwardedFor: "127.0.0.1",
      host: "console.example:9443",
      forwardedHost: "console.example:9443",
      forwardedPort: "9443",
      forwardedProto: "https",
      realIp: "127.0.0.1",
      via: "1.1 commons-console",
    });
    expect(String(headers.headers["set-cookie"])).toContain("commons_console=fixture");
    const events = await fetch(`${consoleRuntime.url}/v1/console/events`);
    expect(events.headers.get("content-type")).toContain("text/event-stream");
    expect(await events.text()).toContain("event: activity");

    let rogueRequests = 0;
    const rogue = createServer((_request, response) => {
      rogueRequests += 1;
      response.writeHead(418).end();
    });
    const roguePort = await listen(rogue);
    const absoluteForm = await rawGet(
      consoleRuntime.url,
      `http://127.0.0.1:${roguePort}/v1/headers`,
    );
    expect(absoluteForm.statusCode).toBe(200);
    expect(rogueRequests).toBe(0);

    expect(await stopChild(consoleRuntime.child)).toBe(0);
  });

  it("fails readiness without exposing the upstream error", async () => {
    const root = temporaryDirectory();
    writeFileSync(join(root, "index.html"), "fixture");
    const relay = createServer((_request, response) => response.writeHead(503).end());
    const relayPort = await listen(relay);
    const consoleRuntime = await startConsole(root, relayPort);
    const ready = await fetch(`${consoleRuntime.url}/readyz`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toEqual({
      ok: false,
      ready: false,
      reason: "relay_unavailable",
      service: "commons-console",
    });
    expect(await stopChild(consoleRuntime.child)).toBe(0);
  });

  it("fails closed for an invalid trusted public origin", async () => {
    const root = temporaryDirectory();
    writeFileSync(join(root, "index.html"), "fixture");
    const relay = createServer((_request, response) => response.writeHead(200).end());
    const relayPort = await listen(relay);
    await expect(startConsole(root, relayPort, "https://user:secret@console.example/path"))
      .rejects.toThrow("COMMONS_CONSOLE_PUBLIC_ORIGIN");
  });

  it("defines a non-root image from a prebuilt static bundle", () => {
    const dockerfile = resolve(repositoryRoot, "deploy/console/Dockerfile");
    const contents = readFileSync(dockerfile, "utf8");
    expect(contents).toContain("COPY console-dist/ /srv/console/");
    expect(contents).toContain("USER node");
    expect(contents).toContain("STOPSIGNAL SIGTERM");
    expect(contents).toContain("http://127.0.0.1:8080/readyz");
    expect(contents).not.toMatch(/npm\s+(ci|install|pack)/u);
  });
});
