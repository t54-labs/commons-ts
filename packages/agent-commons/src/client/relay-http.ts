import type {Response as UndiciResponse} from "undici";
import type {CommonsEnvironment, RemoteDefinition} from "../config/index.js";
import {RemoteClientError, RemotePolicyDenied} from "../contracts/index.js";
import {canonicalJson} from "../core/index.js";
import {isRecord} from "./relay-response.js";

interface RelayErrorPayload {
  error?: unknown;
  error_code?: unknown;
  error_source?: unknown;
  details?: unknown;
  remediation?: unknown;
}

function normalizedDetails(value: unknown): Record<string, unknown> {
  return isRecord(value) ? {...value} : {};
}

function messageFrom(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

export function proxyValue(
  environment: CommonsEnvironment,
  uppercase: string,
  lowercase: string,
): string {
  return environment[uppercase] ?? environment[lowercase] ?? "";
}

export function isLoopback(url: URL): boolean {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return (
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname.startsWith("127.") ||
    hostname.startsWith("::ffff:127.")
  );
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

export function missingStatusEndpoint(error: unknown): boolean {
  return (
    error instanceof RemoteClientError &&
    (error.code === "relay_http_404" || Number(error.details["http_status"]) === 404)
  );
}

export async function errorFromHttpResponse(
  response: UndiciResponse,
  maxResponseBytes: number,
): Promise<RemoteClientError> {
  try {
    return errorFromResponse(response.status, await readBoundedJson(response, maxResponseBytes));
  } catch (error: unknown) {
    if (error instanceof RemoteClientError && error.code === "relay_response_too_large") {
      throw error;
    }
    return errorFromResponse(response.status, {});
  }
}

export function cookiePair(response: UndiciResponse): string {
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

export async function readBoundedJson(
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

export function requestUrl(
  remote: RemoteDefinition,
  path: string,
  query: Readonly<Record<string, unknown>>,
): URL {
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

export function projectMismatch(
  project: string,
  field: "payload_project_id" | "query_project_id",
  embedded: unknown,
): RemoteClientError {
  return new RemoteClientError(
    `project context does not match the request ${
      field === "payload_project_id" ? "payload" : "query"
    }`,
    {
      code: "project_context_mismatch",
      details: {project, [field]: embedded},
      remediation: "Use one --project value for the entire command.",
    },
  );
}

export function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function serializePayload(payload: Record<string, unknown>): string {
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
