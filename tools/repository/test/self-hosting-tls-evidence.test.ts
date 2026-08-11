import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

describe("self-hosting TLS evidence", () => {
  it("backs the TLS proxy claim with a secure authenticated Console session", () => {
    const smoke = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/smoke.sh"),
      "utf8",
    );
    const proxy = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/tls-smoke-proxy.mjs"),
      "utf8",
    );
    const compose = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/compose.yaml"),
      "utf8",
    );
    const publicOrigin = smoke.indexOf(
      'export COMMONS_CONSOLE_PUBLIC_ORIGIN="https://127.0.0.1:${COMMONS_TLS_PROXY_PORT}"',
    );
    const composeStart = smoke.indexOf("compose up --detach relay console");
    const proxyStart = smoke.indexOf('tls-smoke-proxy.mjs" serve');
    const readiness = smoke.indexOf('tls-smoke-proxy.mjs" wait-ready');
    const authenticatedSession = smoke.indexOf(
      'tls-smoke-proxy.mjs" verify-console-session',
    );
    const evidenceClaim = smoke.indexOf("tls_proxy: true");

    expect(publicOrigin).toBeGreaterThan(-1);
    expect(composeStart).toBeGreaterThan(publicOrigin);
    expect(compose).toContain(
      "COMMONS_CONSOLE_PUBLIC_ORIGIN: ${COMMONS_CONSOLE_PUBLIC_ORIGIN:-}",
    );
    expect(proxyStart).toBeGreaterThan(composeStart);
    expect(readiness).toBeGreaterThan(proxyStart);
    expect(authenticatedSession).toBeGreaterThan(readiness);
    expect(evidenceClaim).toBeGreaterThan(authenticatedSession);

    expect(smoke).toContain(
      '-addext "subjectAltName=DNS:localhost,IP:127.0.0.1"',
    );
    expect(smoke).toContain('export COMMONS_TLS_CA_FILE="$COMMONS_TLS_CERT_FILE"');
    expect(`${smoke}\n${proxy}`).not.toMatch(/rejectUnauthorized\s*:\s*false/u);
    expect(proxy).toContain('ca: readFileSync(configuredPath("COMMONS_TLS_CA_FILE"))');
    expect(proxy).toContain("rejectUnauthorized: true");
    expect(proxy).toContain('host = "127.0.0.1"');
    expect(proxy).toContain('path: "/readyz"');
    expect(proxy).toContain('path: "/v1/console/session"');
    expect(proxy).toContain('attributes.get("path") !== "/"');
    expect(proxy).toContain('attributes.has("httponly")');
    expect(proxy).toContain('attributes.has("secure")');
    expect(proxy).toContain(
      'attributes.get("samesite")?.toLowerCase() !== "strict"',
    );
    expect(proxy).toContain('const maxAge = Number(attributes.get("max-age"))');
    expect(proxy).toContain("headers: {Cookie: cookie}");
    expect(proxy).toContain('path: "/v1/console/overview"');
    expect(proxy).toContain("observeConsoleSse(");
    expect(proxy).toContain("/v1/console/events?after=");
    expect(proxy).toContain('body: "tls-console-sse-live-marker"');
    expect(proxy).toContain("secure_console_cookie_session: true");
    expect(proxy).toContain("tls_console_sse_activity: true");
    expect(proxy).toContain("tls_console_sse_message: true");
    expect(proxy).toContain(
      'payload.workspace?.id !== process.env.COMMONS_WORKSPACE_ID',
    );

    const sanitizeForwardedHeaders = proxy.indexOf('normalized.startsWith("x-forwarded-")');
    const assertHttpsForwarding = proxy.indexOf('headers["x-forwarded-proto"] = "https"');
    expect(sanitizeForwardedHeaders).toBeGreaterThan(-1);
    expect(assertHttpsForwarding).toBeGreaterThan(sanitizeForwardedHeaders);
    expect(proxy).toContain('headers["x-forwarded-port"] = String(boundPort)');
  });

  it("records the exact smoke-test toolchain and TLS proof fields", () => {
    const smoke = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/smoke.sh"),
      "utf8",
    );
    expect(smoke).toContain('COMMONS_SMOKE_NODE_VERSION="$(node --version)"');
    expect(smoke).toContain('COMMONS_SMOKE_NPM_VERSION="$(npm --version)"');
    expect(smoke).toContain(
      'COMMONS_SMOKE_COMPOSE_VERSION="$(docker compose version --short)"',
    );
    expect(smoke).toContain('COMMONS_SMOKE_NODE_VERSION" == "v24.14.0"');
    expect(smoke).toContain('COMMONS_SMOKE_NPM_VERSION" == "11.19.0"');
    expect(smoke).toContain("secure_console_cookie_session:");
    expect(smoke).toContain("tls_console_sse_activity:");
    expect(smoke).toContain("tls_console_sse_message:");
    expect(smoke).toContain('node: process.env.COMMONS_SMOKE_NODE_VERSION');
    expect(smoke).toContain('npm: process.env.COMMONS_SMOKE_NPM_VERSION');
    expect(smoke).toContain('compose: process.env.COMMONS_SMOKE_COMPOSE_VERSION');
    expect(smoke).toContain('kit_manifest_sha256: createHash("sha256")');
  });
});
