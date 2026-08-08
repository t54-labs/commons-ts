import {createHmac, randomBytes, timingSafeEqual} from "node:crypto";

export const CONSOLE_COOKIE_NAME = "commons_console_session";
export const CONSOLE_SESSION_TTL_SECONDS = 12 * 60 * 60;

export interface EncodeConsoleSessionOptions {
  nowSeconds?: () => number;
  nonce?: () => string;
  expiresAt?: number;
}

function signature(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

function secureEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

export function encodeConsoleSession(
  secret: string,
  options: EncodeConsoleSessionOptions = {},
): string {
  const nowSeconds = options.nowSeconds ?? (() => Date.now() / 1_000);
  const expiresAt = options.expiresAt ?? Math.floor(nowSeconds()) + CONSOLE_SESSION_TTL_SECONDS;
  const nonce = (options.nonce ?? (() => randomBytes(18).toString("base64url")))();
  const payload = `${expiresAt}:${nonce}`;
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${signature(secret, payload)}`;
}

export function verifyConsoleSession(
  secret: string,
  value: string | null | undefined,
  nowSeconds: () => number = () => Date.now() / 1_000,
): boolean {
  if (!value || !value.includes(".")) return false;
  const separator = value.lastIndexOf(".");
  const encoded = value.slice(0, separator);
  const suppliedSignature = value.slice(separator + 1);
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded) || !/^[a-f0-9]{64}$/u.test(suppliedSignature)) {
    return false;
  }
  let payload: string;
  try {
    payload = Buffer.from(encoded, "base64url").toString("utf8");
    if (Buffer.from(payload, "utf8").toString("base64url") !== encoded) return false;
  } catch {
    return false;
  }
  const colon = payload.indexOf(":");
  if (colon <= 0 || colon === payload.length - 1) return false;
  const expiryText = payload.slice(0, colon);
  if (!/^\d+$/u.test(expiryText)) return false;
  const expiry = Number(expiryText);
  if (!Number.isSafeInteger(expiry) || expiry < Math.floor(nowSeconds())) return false;
  return secureEqual(suppliedSignature, signature(secret, payload));
}

export function cookieValue(header: string | string[] | undefined, name: string): string | null {
  const value = Array.isArray(header) ? header.join("; ") : (header ?? "");
  for (const part of value.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

function requestHost(hostHeader: string | undefined): string {
  const value = (hostHeader ?? "").trim().toLowerCase();
  if (value.startsWith("[")) {
    const closing = value.indexOf("]");
    return closing > 0 ? value.slice(1, closing) : value;
  }
  return value.split(":", 1)[0] ?? "";
}

export function consoleSessionCookie(
  value: string,
  maxAge: number,
  headers: {host?: string; forwardedProto?: string},
): string {
  const forwardedProto = (headers.forwardedProto ?? "")
    .split(",", 1)[0]!
    .trim()
    .toLowerCase();
  const host = requestHost(headers.host);
  const secure =
    forwardedProto === "https" || !new Set(["localhost", "127.0.0.1", "::1"]).has(host);
  return [
    `${CONSOLE_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
