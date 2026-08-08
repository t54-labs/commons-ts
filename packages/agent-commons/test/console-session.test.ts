import {createHmac} from "node:crypto";
import {describe, expect, it} from "vitest";
import {
  CONSOLE_COOKIE_NAME,
  CONSOLE_SESSION_TTL_SECONDS,
  consoleSessionCookie,
  cookieValue,
  encodeConsoleSession,
  verifyConsoleSession,
} from "../src/relay/console-session.js";

describe("Console session security", () => {
  it("signs an opaque bounded session and rejects expiry and tampering", () => {
    const session = encodeConsoleSession("fixture-secret", {
      nowSeconds: () => 1_786_180_000,
      nonce: () => "fixture-nonce",
    });
    const [encoded, suppliedSignature] = session.split(".");
    const payload = Buffer.from(encoded!, "base64url").toString("utf8");

    expect(payload).toBe(`${1_786_180_000 + CONSOLE_SESSION_TTL_SECONDS}:fixture-nonce`);
    expect(suppliedSignature).toBe(
      createHmac("sha256", "fixture-secret").update(payload).digest("hex"),
    );
    expect(verifyConsoleSession("fixture-secret", session, () => 1_786_180_001)).toBe(true);
    expect(
      verifyConsoleSession(
        "fixture-secret",
        session,
        () => 1_786_180_000 + CONSOLE_SESSION_TTL_SECONDS + 1,
      ),
    ).toBe(false);
    expect(verifyConsoleSession("wrong-secret", session, () => 1_786_180_001)).toBe(false);
    expect(verifyConsoleSession("fixture-secret", `${encoded}.${"0".repeat(64)}`)).toBe(false);
    expect(verifyConsoleSession("fixture-secret", "not-a-session")).toBe(false);
  });

  it("emits strict cookies and marks non-loopback or proxied HTTPS sessions Secure", () => {
    expect(consoleSessionCookie("session", 60, {host: "127.0.0.1:8766"})).toBe(
      `${CONSOLE_COOKIE_NAME}=session; Path=/; HttpOnly; SameSite=Strict; Max-Age=60`,
    );
    expect(consoleSessionCookie("session", 60, {host: "[::1]:8766"})).not.toContain("Secure");
    expect(consoleSessionCookie("session", 60, {host: "commons.example"})).toContain("Secure");
    expect(
      consoleSessionCookie("session", 60, {
        host: "127.0.0.1:8766",
        forwardedProto: "https, http",
      }),
    ).toContain("Secure");
    expect(cookieValue(`theme=dark; ${CONSOLE_COOKIE_NAME}=signed.value`, CONSOLE_COOKIE_NAME)).toBe(
      "signed.value",
    );
  });
});
