import {spawnSync} from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cliEntrypoint = join(packageRoot, "dist", "cli", "commons.js");
const runner = join(packageRoot, "dist", "testing", "authenticated-codex-host-runner.js");
const fakeHost = join(packageRoot, "test", "fixtures", "fake-codex-host.mjs");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, {force: true, recursive: true});
});

describe("authenticated Codex host runner", () => {
  it("proves the full orchestration and cleanup path without a real credential or model", () => {
    const root = mkdtempSync(join(tmpdir(), "commons-authenticated-codex-fixture-"));
    roots.push(root);
    const executable = join(root, "fake-codex");
    const credential = join(root, "auth.json");
    const ready = join(root, "host-ready.json");
    writeFileSync(
      executable,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeHost)} "$@"\n`,
      {mode: 0o700},
    );
    chmodSync(executable, 0o700);
    writeFileSync(credential, "{\"fixture\":true}\n", {mode: 0o600});
    const result = spawnSync(process.execPath, [runner], {
      cwd: root,
      encoding: "utf8",
      env: {
        LANG: "C",
        PATH: process.env["PATH"],
        COMMONS_TEST_CLI_ENTRYPOINT: cliEntrypoint,
        COMMONS_TEST_CODEX_AUTH_FILE: credential,
        COMMONS_TEST_CODEX_BIN: executable,
        COMMONS_TEST_CODEX_TIMEOUT_MS: "30000",
        COMMONS_TEST_ALLOW_FIXTURE_HOST: "1",
        COMMONS_TEST_HOST_EVIDENCE_KIND: "fixture",
        COMMONS_TEST_HOST_READY_FILE: ready,
      },
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1_048_576,
      timeout: 60_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      ok: true,
      authenticated: false,
      evidence_kind: "fixture",
      gate: "fixture-codex-host",
      codex_version: "codex-cli 0.0.0-fixture",
      hooks: {
        installed_handlers: 7,
        exact_entrypoint_handlers: 7,
        removed_handlers: 7,
        trust_bypass_warnings: 0,
      },
      runtime: {
        agent_status: "idle",
        event_counts: {
          prompt_submit: 1,
          session_start: 1,
          tool_after: 1,
          tool_before: 1,
          turn_stop: 1,
        },
        fencing_epoch: 1,
        lease_mode: "write",
        session_count: 1,
      },
      privacy: {sqlite_integrity: true, sensitive_content_absent: true},
      cleanup: {
        credential_removed: true,
        hook_removed: true,
        lease_released: true,
        temporary_root_removed: true,
      },
      host_attestation: {
        expected_sha256_matched: false,
        macos_code_signature: null,
      },
    });
    expect(report.codex_executable_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(existsSync(ready)).toBe(false);
  });
});
