import type {CommonsEnvironment} from "../config/index.js";

export const CANONICAL_AGENT_RUNTIMES = ["codex", "claude-code", "cline"] as const;

export type CanonicalAgentRuntime = (typeof CANONICAL_AGENT_RUNTIMES)[number];
export type RuntimeIdentitySource = "adapter" | "explicit" | "fallback";

export interface RuntimeAdapterHint {
  provided: boolean;
  valid: boolean;
  runtime: CanonicalAgentRuntime | null;
  source: "COMMONS_AGENT_RUNTIME" | null;
}

export interface RuntimeIdentityResolution {
  runtime: string;
  source: RuntimeIdentitySource;
  fallback: boolean;
}

const runtimeAliases = new Map<string, CanonicalAgentRuntime>([
  ["codex", "codex"],
  ["claude", "claude-code"],
  ["claude-code", "claude-code"],
  ["claude_code", "claude-code"],
  ["cline", "cline"],
]);

function runtimeValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function inspectRuntimeAdapterHint(
  environment: CommonsEnvironment,
): RuntimeAdapterHint {
  if (!Object.hasOwn(environment, "COMMONS_AGENT_RUNTIME")) {
    return {provided: false, valid: false, runtime: null, source: null};
  }
  const value = runtimeValue(environment["COMMONS_AGENT_RUNTIME"]);
  if (!value) return {provided: false, valid: false, runtime: null, source: null};
  const runtime = runtimeAliases.get(value.toLowerCase()) ?? null;
  return {
    provided: true,
    valid: runtime !== null,
    runtime,
    source: "COMMONS_AGENT_RUNTIME",
  };
}

export function normalizeRegisteredRuntime(value: unknown): string {
  const runtime = runtimeValue(value);
  return runtime && runtime.toLowerCase() !== "auto" ? runtime : "custom";
}

export function resolveRuntimeIdentity(
  requested: unknown,
  environment: CommonsEnvironment,
): RuntimeIdentityResolution {
  const explicit = runtimeValue(requested);
  if (explicit && explicit.toLowerCase() !== "auto") {
    return {runtime: explicit, source: "explicit", fallback: false};
  }
  const adapter = inspectRuntimeAdapterHint(environment);
  if (adapter.runtime) {
    return {runtime: adapter.runtime, source: "adapter", fallback: false};
  }
  return {runtime: "custom", source: "fallback", fallback: true};
}
