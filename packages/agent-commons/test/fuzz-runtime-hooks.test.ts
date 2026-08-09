import {mkdirSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import fc from "fast-check";
import {afterEach, describe, expect, it} from "vitest";
import {CommonsError} from "../src/contracts/index.js";
import {
  parseRuntimeHookEnvelope,
  parseRuntimeHookResult,
  translateClaudeHookInput,
  translateClineHookInput,
  translateCodexHookInput,
} from "../src/runtime-adapters/index.js";

type Runtime = "claude-code" | "cline" | "codex";

const temporaryDirectories: string[] = [];
const privateMarker = "FUZZ_PRIVATE_MARKER_MUST_NOT_PERSIST";

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-runtime-hook-fuzz-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runs(defaultRuns: number): number {
  const configured = Number(process.env["COMMONS_FUZZ_RUNS"] ?? defaultRuns);
  return Number.isSafeInteger(configured) && configured >= 1 && configured <= 5_000
    ? configured
    : defaultRuns;
}

function expectDomainError(error: unknown): void {
  expect(error).toBeInstanceOf(CommonsError);
  const commons = error as CommonsError;
  expect(commons.code).toMatch(/^[a-z][a-z0-9_]*$/u);
  expect(JSON.stringify({code: commons.code, details: commons.details, message: commons.message}).length)
    .toBeLessThan(65_536);
}

function objectFields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {arbitrary_value: value};
}

function validishInput(runtime: Runtime, value: unknown, workspace: string): unknown {
  const extra = objectFields(value);
  if (runtime === "codex") {
    return {
      ...extra,
      cwd: workspace,
      hook_event_name: "SessionStart",
      private_noise: privateMarker,
      session_id: "codex-fuzz-session",
      source: "startup",
    };
  }
  if (runtime === "claude-code") {
    return {
      ...extra,
      cwd: workspace,
      hook_event_name: "SessionStart",
      private_noise: privateMarker,
      session_id: "claude-fuzz-session",
      source: "startup",
    };
  }
  return {
    ...extra,
    hookName: "agent_start",
    private_noise: privateMarker,
    sessionContext: {rootSessionId: "cline-fuzz-root"},
    taskId: "cline-fuzz-task",
    timestamp: "2026-08-09T03:00:00.000Z",
    workspaceRoots: [workspace],
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("deterministic native runtime hook JSON fuzzing", () => {
  it("fails malformed Codex, Claude Code, and Cline payloads closed without retaining noise", () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const arbitraryJson = fc.jsonValue({maxDepth: 5, stringUnit: "binary"});

    fc.assert(
      fc.property(
        fc.constantFrom<Runtime>("codex", "claude-code", "cline"),
        arbitraryJson,
        fc.boolean(),
        (runtime, generated, makeValidish) => {
          const input = makeValidish ? validishInput(runtime, generated, workspace) : generated;
          try {
            const translated = runtime === "codex"
              ? translateCodexHookInput(input, {now: () => new Date("2026-08-09T03:00:00Z")})
              : runtime === "claude-code"
                ? translateClaudeHookInput(input, {now: () => new Date("2026-08-09T03:00:00Z")})
                : translateClineHookInput(input);
            expect(translated.envelope.runtime).toBe(runtime);
            expect(parseRuntimeHookEnvelope(translated.envelope)).toEqual(translated.envelope);
            const serialized = JSON.stringify(translated);
            expect(serialized.length).toBeLessThan(16_384);
            expect(serialized).not.toContain(privateMarker);
          } catch (error: unknown) {
            expectDomainError(error);
          }

          for (const parser of [parseRuntimeHookEnvelope, parseRuntimeHookResult] as const) {
            try {
              const parsed = parser(generated);
              expect(JSON.stringify(parsed).length).toBeLessThan(16_384);
            } catch (error: unknown) {
              expectDomainError(error);
            }
          }
        },
      ),
      {endOnFailure: true, numRuns: runs(600), seed: 0x10_02_09},
    );
  });
});
