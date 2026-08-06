import {describe, expect, it} from "vitest";
import {
  inspectRuntimeAdapterHint,
  normalizeRegisteredRuntime,
  resolveRuntimeIdentity,
} from "../src/runtime/index.js";

describe("runtime identity resolution", () => {
  it("prefers an explicit non-auto runtime over an adapter hint", () => {
    expect(
      resolveRuntimeIdentity("review-harness", {COMMONS_AGENT_RUNTIME: "codex"}),
    ).toEqual({runtime: "review-harness", source: "explicit", fallback: false});
  });

  it("uses only an explicit supported adapter hint for automatic identity", () => {
    expect(resolveRuntimeIdentity("auto", {COMMONS_AGENT_RUNTIME: "codex"})).toEqual({
      runtime: "codex",
      source: "adapter",
      fallback: false,
    });
    expect(resolveRuntimeIdentity(undefined, {COMMONS_AGENT_RUNTIME: "claude"})).toEqual({
      runtime: "claude-code",
      source: "adapter",
      fallback: false,
    });
    expect(resolveRuntimeIdentity("AUTO", {COMMONS_AGENT_RUNTIME: "cline"})).toEqual({
      runtime: "cline",
      source: "adapter",
      fallback: false,
    });
  });

  it("falls back conservatively instead of inferring or persisting auto", () => {
    expect(resolveRuntimeIdentity("auto", {})).toEqual({
      runtime: "custom",
      source: "fallback",
      fallback: true,
    });
    expect(resolveRuntimeIdentity(undefined, {COMMONS_AGENT_RUNTIME: "unknown"})).toEqual({
      runtime: "custom",
      source: "fallback",
      fallback: true,
    });
    expect(normalizeRegisteredRuntime(" auto ")).toBe("custom");
    expect(normalizeRegisteredRuntime(undefined)).toBe("custom");
    expect(normalizeRegisteredRuntime("custom-runner")).toBe("custom-runner");
    expect(normalizeRegisteredRuntime(Object.create(null))).toBe("custom");
    expect(
      normalizeRegisteredRuntime({
        [Symbol.toPrimitive](): never {
          throw new Error("must not execute caller coercion hooks");
        },
      }),
    ).toBe("custom");
  });

  it("reports adapter hints without exposing unsupported values", () => {
    expect(inspectRuntimeAdapterHint({COMMONS_AGENT_RUNTIME: "claude_code"})).toEqual({
      provided: true,
      valid: true,
      runtime: "claude-code",
      source: "COMMONS_AGENT_RUNTIME",
    });
    expect(inspectRuntimeAdapterHint({COMMONS_AGENT_RUNTIME: "constructor"})).toEqual({
      provided: true,
      valid: false,
      runtime: null,
      source: "COMMONS_AGENT_RUNTIME",
    });
    const inheritedEnvironment = Object.create({
      COMMONS_AGENT_RUNTIME: "codex",
    }) as Record<string, string | undefined>;
    expect(inspectRuntimeAdapterHint(inheritedEnvironment)).toEqual({
      provided: false,
      valid: false,
      runtime: null,
      source: null,
    });
  });
});
