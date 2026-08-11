import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {createServer as createHttpServer, type Server, type ServerResponse} from "node:http";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const proxyPath = resolve(repositoryRoot, "deploy/self-hosting/tls-smoke-proxy.mjs");
const integrationTimeout = 45_000;

interface CertificateFiles {
  certificatePath: string;
  keyPath: string;
}

interface ProcessResult {
  code: number | null;
  error?: Error;
  signal: NodeJS.Signals | null;
  stderr: string;
  stdout: string;
}

interface ObservedProcess {
  child: ChildProcess;
  firstStdoutLine: Promise<string | null>;
  result: Promise<ProcessResult>;
}

interface RunningProxy {
  environment: NodeJS.ProcessEnv;
  port: number;
}

interface TestUpstream {
  port: number;
  requestCount: () => number;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolveDeferred) => {
    resolvePromise = resolveDeferred;
  });
  return {promise, resolve: resolvePromise};
}

function observeProcess(child: ChildProcess): ObservedProcess {
  if (!child.stdout || !child.stderr) {
    child.kill("SIGKILL");
    throw new Error("observed child process must pipe stdout and stderr");
  }

  let stderr = "";
  let stdout = "";
  let settled = false;
  const firstLine = deferred<string | null>();
  const result = deferred<ProcessResult>();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    const newline = stdout.indexOf("\n");
    if (newline >= 0) firstLine.resolve(stdout.slice(0, newline));
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
    if (settled) return;
    settled = true;
    firstLine.resolve(null);
    result.resolve(error
      ? {code, error, signal, stderr, stdout}
      : {code, signal, stderr, stdout});
  };
  child.once("error", (error) => finish(null, null, error));
  child.once("exit", (code, signal) => finish(code, signal));
  return {child, firstStdoutLine: firstLine.promise, result: result.promise};
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeout: number,
  message: string,
  onTimeout?: () => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(message));
    }, timeout);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stopProcess(process: ObservedProcess): Promise<void> {
  if (process.child.exitCode !== null || process.child.signalCode !== null) {
    await process.result;
    return;
  }
  process.child.kill("SIGTERM");
  try {
    await withTimeout(process.result, 5_000, "child process ignored SIGTERM");
  } catch (error) {
    process.child.kill("SIGKILL");
    await withTimeout(process.result, 5_000, "child process ignored SIGKILL");
    throw error;
  }
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
  try {
    await withTimeout(closed, 5_000, "test HTTP server did not close");
  } catch (error) {
    server.closeAllConnections();
    await withTimeout(closed, 5_000, "test HTTP server remained open after force-close");
    throw error;
  }
}

class TestResources {
  readonly root = mkdtempSync(join(tmpdir(), "commons-tls-proxy-test-"));
  readonly processes: ObservedProcess[] = [];
  readonly servers: Server[] = [];

  observe(child: ChildProcess): ObservedProcess {
    const process = observeProcess(child);
    this.processes.push(process);
    return process;
  }

  track(server: Server): Server {
    this.servers.push(server);
    return server;
  }

  async dispose(): Promise<void> {
    const failures: unknown[] = [];
    const processResults = await Promise.allSettled(this.processes.map(stopProcess));
    failures.push(...processResults.filter((result) => result.status === "rejected")
      .map((result) => result.reason));
    const serverResults = await Promise.allSettled(this.servers.map(closeServer));
    failures.push(...serverResults.filter((result) => result.status === "rejected")
      .map((result) => result.reason));
    try {
      rmSync(this.root, {force: true, recursive: true});
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) throw new AggregateError(failures, "TLS test cleanup failed");
  }
}

async function usingResources(
  run: (resources: TestResources) => Promise<void>,
): Promise<void> {
  const resources = new TestResources();
  let failed = false;
  let failure: unknown;
  try {
    await run(resources);
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await resources.dispose();
  } catch (cleanupError) {
    if (failed) {
      throw new AggregateError([failure, cleanupError], "TLS test and cleanup both failed");
    }
    throw cleanupError;
  }
  if (failed) throw failure;
}

function createCertificate(
  resources: TestResources,
  name: string,
  subjectAlternativeName: string,
): CertificateFiles {
  const certificatePath = join(resources.root, `${name}-cert.pem`);
  const keyPath = join(resources.root, `${name}-key.pem`);
  const result = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-sha256",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      `subjectAltName=${subjectAlternativeName}`,
      "-keyout",
      keyPath,
      "-out",
      certificatePath,
    ],
    {encoding: "utf8", timeout: 10_000},
  );
  if (result.error || result.status !== 0) {
    throw new Error(`failed to generate ${name} certificate: ${result.error?.message ?? result.stderr}`);
  }
  return {certificatePath, keyPath};
}

async function startUpstream(resources: TestResources): Promise<TestUpstream> {
  let requestCount = 0;
  const streams = new Set<ServerResponse>();
  const server = resources.track(createHttpServer((request, response) => {
    requestCount += 1;
    if (
      request.headers["x-forwarded-for"] !== "127.0.0.1"
      || request.headers["x-forwarded-proto"] !== "https"
    ) {
      response.writeHead(500);
      response.end("missing trusted forwarding metadata");
      return;
    }
    if (request.method === "GET" && request.url === "/readyz") {
      response.writeHead(200);
      response.end("ready");
      return;
    }
    if (request.method === "POST" && request.url === "/v1/console/session") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.once("end", () => {
        let payload: {token?: unknown};
        try {
          payload = JSON.parse(body) as {token?: unknown};
        } catch {
          response.writeHead(400);
          response.end("invalid JSON");
          return;
        }
        if (payload.token !== "integration-token") {
          response.writeHead(401);
          response.end("wrong token");
          return;
        }
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": [
            "commons_console_session=verified; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=60",
          ],
        });
        response.end('{"ok":true}');
      });
      return;
    }
    if (
      request.method === "GET"
      && request.url === "/v1/console/overview"
      && request.headers.cookie === "commons_console_session=verified"
    ) {
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end('{"workspace":{"id":"integration-workspace"},"latest_event_id":0}');
      return;
    }
    if (
      request.method === "GET"
      && request.url === "/v1/console/events?after=0&project_id=integration-workspace"
      && request.headers.cookie === "commons_console_session=verified"
    ) {
      streams.add(response);
      response.once("close", () => streams.delete(response));
      response.writeHead(200, {
        "Cache-Control": "no-cache",
        "Content-Type": "text/event-stream; charset=utf-8",
      });
      response.write(": keep-alive\n\n");
      return;
    }
    if (
      request.method === "POST"
      && request.url === "/v1/agents/register"
      && request.headers.authorization === "Bearer integration-token"
      && request.headers["x-commons-project"] === "integration-workspace"
    ) {
      request.resume();
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end('{"agent_id":"agent_tls_sse"}');
      return;
    }
    if (
      request.method === "POST"
      && request.url === "/v1/messages"
      && request.headers.authorization === "Bearer integration-token"
      && request.headers["x-commons-project"] === "integration-workspace"
    ) {
      request.resume();
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end('{"message_id":"message_tls_sse"}');
      for (const stream of streams) {
        stream.write('id: 1\nevent: activity\ndata: {"event_type":"message.sent","message_id":"message_tls_sse"}\n\n');
      }
      return;
    }
    response.writeHead(404);
    response.end();
  }));
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test upstream did not bind a TCP port");
  }
  return {port: address.port, requestCount: () => requestCount};
}

function baseEnvironment(
  upstreamPort: number,
  tokenPath: string,
  certificate: CertificateFiles,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    COMMONS_CONSOLE_PORT: String(upstreamPort),
    COMMONS_CONSOLE_TOKEN_FILE: tokenPath,
    COMMONS_RELAY_TOKEN_FILE: tokenPath,
    COMMONS_TLS_CA_FILE: certificate.certificatePath,
    COMMONS_TLS_CERT_FILE: certificate.certificatePath,
    COMMONS_TLS_KEY_FILE: certificate.keyPath,
    COMMONS_WORKSPACE_ID: "integration-workspace",
  };
}

async function startProxy(
  resources: TestResources,
  environment: NodeJS.ProcessEnv,
): Promise<RunningProxy> {
  const observed = resources.observe(spawn(
    process.execPath,
    [proxyPath, "serve-ephemeral"],
    {env: environment, stdio: ["ignore", "pipe", "pipe"]},
  ));
  const line = await withTimeout(
    observed.firstStdoutLine,
    5_000,
    "TLS proxy did not report its bound port",
    () => observed.child.kill("SIGKILL"),
  );
  if (line === null) {
    const result = await observed.result;
    throw new Error(`TLS proxy exited before listening: ${result.error?.message ?? result.stderr}`);
  }
  const payload = JSON.parse(line) as {host?: unknown; ok?: unknown; port?: unknown};
  if (
    payload.ok !== true
    || payload.host !== "127.0.0.1"
    || !Number.isInteger(payload.port)
    || Number(payload.port) < 1
    || Number(payload.port) > 65_535
  ) {
    throw new Error(`TLS proxy reported an invalid listening address: ${line}`);
  }
  const port = Number(payload.port);
  return {
    environment: {...environment, COMMONS_TLS_PROXY_PORT: String(port)},
    port,
  };
}

async function runCommand(
  resources: TestResources,
  command: string,
  environment: NodeJS.ProcessEnv,
  timeout = 20_000,
): Promise<ProcessResult> {
  const observed = resources.observe(spawn(
    process.execPath,
    [proxyPath, command],
    {env: environment, stdio: ["ignore", "pipe", "pipe"]},
  ));
  return withTimeout(
    observed.result,
    timeout,
    `${command} did not exit within ${String(timeout)}ms`,
    () => observed.child.kill("SIGKILL"),
  );
}

function expectCommandSuccess(result: ProcessResult): void {
  expect(result.error).toBeUndefined();
  expect(result.code, result.stderr).toBe(0);
}

describe("TLS smoke proxy", () => {
  it("verifies readiness, the secure Console session, and live SSE with the pinned CA", async () => {
    await usingResources(async (resources) => {
      const certificate = createCertificate(
        resources,
        "trusted",
        "DNS:localhost,IP:127.0.0.1",
      );
      const tokenPath = join(resources.root, "console-token");
      writeFileSync(tokenPath, "integration-token\n", {mode: 0o600});
      const upstream = await startUpstream(resources);
      const proxy = await startProxy(
        resources,
        baseEnvironment(upstream.port, tokenPath, certificate),
      );

      expect(proxy.port).toBeGreaterThan(0);
      expectCommandSuccess(await runCommand(resources, "wait-ready", proxy.environment));
      const sessionResult = await runCommand(
        resources,
        "verify-console-session",
        proxy.environment,
      );
      expectCommandSuccess(sessionResult);
      const evidence = JSON.parse(sessionResult.stdout) as Record<string, unknown>;
      expect(evidence).toEqual({
        ok: true,
        secure_console_cookie_session: true,
        tls_console_sse_activity: true,
        tls_console_sse_message: true,
      });
      expect(upstream.requestCount()).toBe(6);
    });
  }, integrationTimeout);

  it("rejects an untrusted certificate even when the caller disables Node TLS checks", async () => {
    await usingResources(async (resources) => {
      const serverCertificate = createCertificate(
        resources,
        "server",
        "DNS:localhost,IP:127.0.0.1",
      );
      const untrustedCertificate = createCertificate(
        resources,
        "untrusted",
        "DNS:localhost,IP:127.0.0.1",
      );
      const tokenPath = join(resources.root, "console-token");
      writeFileSync(tokenPath, "integration-token\n", {mode: 0o600});
      const upstream = await startUpstream(resources);
      const proxy = await startProxy(
        resources,
        baseEnvironment(upstream.port, tokenPath, serverCertificate),
      );
      const result = await runCommand(resources, "verify-console-session", {
        ...proxy.environment,
        COMMONS_TLS_CA_FILE: untrustedCertificate.certificatePath,
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
      });

      expect(result.error).toBeUndefined();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/certificate|self.signed|unable to verify/iu);
      expect(upstream.requestCount()).toBe(0);
    });
  }, integrationTimeout);

  it("rejects a certificate whose SAN does not match the loopback IP", async () => {
    await usingResources(async (resources) => {
      const certificate = createCertificate(resources, "wrong-host", "DNS:localhost");
      const tokenPath = join(resources.root, "console-token");
      writeFileSync(tokenPath, "integration-token\n", {mode: 0o600});
      const upstream = await startUpstream(resources);
      const proxy = await startProxy(
        resources,
        baseEnvironment(upstream.port, tokenPath, certificate),
      );
      const result = await runCommand(resources, "verify-console-session", {
        ...proxy.environment,
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
      });

      expect(result.error).toBeUndefined();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/altname|certificate|hostname|IP: 127\.0\.0\.1/iu);
      expect(upstream.requestCount()).toBe(0);
    });
  }, integrationTimeout);

  it("reports a listen failure immediately when the configured port is occupied", async () => {
    await usingResources(async (resources) => {
      const certificate = createCertificate(
        resources,
        "occupied-port",
        "DNS:localhost,IP:127.0.0.1",
      );
      const tokenPath = join(resources.root, "console-token");
      writeFileSync(tokenPath, "integration-token\n", {mode: 0o600});
      const upstream = await startUpstream(resources);
      const environment = {
        ...baseEnvironment(upstream.port, tokenPath, certificate),
        COMMONS_TLS_PROXY_PORT: String(upstream.port),
      };

      const result = await runCommand(resources, "serve", environment, 3_000);

      expect(result.error).toBeUndefined();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("EADDRINUSE");
    });
  }, integrationTimeout);
});
