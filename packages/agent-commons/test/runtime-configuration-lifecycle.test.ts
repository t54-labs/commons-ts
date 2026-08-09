import {spawnSync} from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  createClineRuntimeHookCommand,
  inspectClaudeRuntimeHooks,
  inspectClineRuntimeHooks,
  inspectCodexRuntimeHooks,
  installClaudeRuntimeHooks,
  installClineRuntimeHooks,
  installCodexRuntimeHooks,
  uninstallClaudeRuntimeHooks,
  uninstallClineRuntimeHooks,
  uninstallCodexRuntimeHooks,
} from "../src/runtime-adapters/index.js";
import {withRuntimeFileLock} from "../src/runtime-adapters/runtime-file-lock.js";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-config-lifecycle-"));
  temporaryDirectories.push(root);
  return root;
}

function exitedProcessId(): number {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
  });
  expect(child.status).toBe(0);
  expect(child.pid).toBeTypeOf("number");
  return child.pid ?? 0;
}

function lockMetadata(pid: number, lockId: string): string {
  return `${JSON.stringify({
    pid,
    lock_id: lockId,
    created_at: new Date().toISOString(),
  })}\n`;
}

function legacyLockMetadata(pid: number): string {
  return `${JSON.stringify({pid, created_at: new Date().toISOString()})}\n`;
}

function identifiedLockMetadata(
  pid: number,
  processToken: string,
  createdAt: string,
): string {
  return `${JSON.stringify({
    pid,
    lock_id: "identified-runtime-lock",
    process_token: processToken,
    created_at: createdAt,
  })}\n`;
}

const codexCommands = {
  command:
    "/opt/node /opt/commons.js --json runtime hook --target codex --managed-by commons-runtime-codex-v1",
  commandWindows:
    "C:\\node.exe C:\\commons.js --json runtime hook --target codex --managed-by commons-runtime-codex-v1",
};

const claudeCommand = {
  command: "/opt/node",
  args: [
    "/opt/commons.js",
    "--json",
    "runtime",
    "hook",
    "--target",
    "claude-code",
    "--managed-by",
    "commons-runtime-claude-v1",
  ],
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("cross-runtime configuration lifecycle", () => {
  it("recovers locks left by a crashed Codex, Claude Code, or Cline installer", () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const config = join(root, "claude-config");
    const cline = join(root, "cline-config");
    const project = join(root, "project");
    const codexLock = join(home, ".codex", "hooks.json.commons.lock");
    const claudeLock = join(config, "settings.json.commons.lock");
    const clineLock = join(cline, "hooks", ".commons-runtime-cline.lock");
    mkdirSync(join(home, ".codex"), {recursive: true});
    mkdirSync(config, {recursive: true});
    mkdirSync(join(cline, "hooks"), {recursive: true});
    mkdirSync(project, {recursive: true});
    const pid = exitedProcessId();
    writeFileSync(codexLock, legacyLockMetadata(pid), {mode: 0o600});
    writeFileSync(claudeLock, lockMetadata(pid, "stale-runtime-lock-claude"), {mode: 0o600});
    writeFileSync(clineLock, legacyLockMetadata(pid), {mode: 0o600});

    expect(installCodexRuntimeHooks({home, project, scope: "user", ...codexCommands}))
      .toMatchObject({configured: true, up_to_date: true});
    expect(installClaudeRuntimeHooks({config, project, scope: "user", ...claudeCommand}))
      .toMatchObject({configured: true, up_to_date: true});
    expect(installClineRuntimeHooks({
      cline,
      project,
      scope: "user",
      ...createClineRuntimeHookCommand("/opt/node", "/opt/commons.js"),
    })).toMatchObject({configured: true, up_to_date: true});
    expect([codexLock, claudeLock, clineLock].map(existsSync)).toEqual([false, false, false]);
  });

  it("keeps user and project installations independently removable for every runtime", () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const config = join(root, "claude-config");
    const cline = join(root, "cline-config");
    const project = join(root, "project");
    mkdirSync(home, {recursive: true});
    mkdirSync(config, {recursive: true});
    mkdirSync(project, {recursive: true});
    const clineCommand = createClineRuntimeHookCommand("/opt/node", "/opt/commons.js");

    expect(installCodexRuntimeHooks({home, project, scope: "user", ...codexCommands}))
      .toMatchObject({requires_trust: true});
    expect(installCodexRuntimeHooks({home, project, scope: "project", ...codexCommands}))
      .toMatchObject({requires_trust: true});
    expect(installClaudeRuntimeHooks({config, project, scope: "user", ...claudeCommand}))
      .toMatchObject({requires_trust: false});
    expect(installClaudeRuntimeHooks({config, project, scope: "project", ...claudeCommand}))
      .toMatchObject({requires_trust: true});
    expect(installClineRuntimeHooks({cline, project, scope: "user", ...clineCommand}))
      .toMatchObject({requires_trust: false});
    expect(installClineRuntimeHooks({cline, project, scope: "project", ...clineCommand}))
      .toMatchObject({requires_trust: true});

    uninstallCodexRuntimeHooks({home, project, scope: "user", ...codexCommands});
    uninstallClaudeRuntimeHooks({config, project, scope: "user", ...claudeCommand});
    uninstallClineRuntimeHooks({cline, project, scope: "user", ...clineCommand});
    expect(inspectCodexRuntimeHooks({home, project, scope: "user", ...codexCommands}).configured)
      .toBe(false);
    expect(inspectClaudeRuntimeHooks({config, project, scope: "user", ...claudeCommand}).configured)
      .toBe(false);
    expect(inspectClineRuntimeHooks({cline, project, scope: "user", ...clineCommand}).configured)
      .toBe(false);
    expect(inspectCodexRuntimeHooks({home, project, scope: "project", ...codexCommands}).configured)
      .toBe(true);
    expect(inspectClaudeRuntimeHooks({config, project, scope: "project", ...claudeCommand}).configured)
      .toBe(true);
    expect(inspectClineRuntimeHooks({cline, project, scope: "project", ...clineCommand}).configured)
      .toBe(true);

    uninstallCodexRuntimeHooks({home, project, scope: "project", ...codexCommands});
    uninstallClaudeRuntimeHooks({config, project, scope: "project", ...claudeCommand});
    uninstallClineRuntimeHooks({cline, project, scope: "project", ...clineCommand});
    expect(inspectCodexRuntimeHooks({home, project, scope: "project", ...codexCommands}).configured)
      .toBe(false);
    expect(inspectClaudeRuntimeHooks({config, project, scope: "project", ...claudeCommand}).configured)
      .toBe(false);
    expect(inspectClineRuntimeHooks({cline, project, scope: "project", ...clineCommand}).configured)
      .toBe(false);
  });
});

describe("runtime configuration lock ownership", () => {
  const policy = {
    label: "Runtime configuration",
    busy_code: "runtime_configuration_busy",
    busy_details: {target: "test"},
    busy_remediation: "Retry after the current writer exits.",
  };

  it("does not reclaim a lock owned by a live process", () => {
    const root = temporaryRoot();
    const lock = join(root, "runtime.lock");
    writeFileSync(lock, lockMetadata(process.pid, "live-runtime-lock"), {mode: 0o600});

    expect(() => withRuntimeFileLock(lock, policy, () => undefined))
      .toThrowError(/being changed by another process/u);
    expect(existsSync(lock)).toBe(true);
  });

  it("recognizes a live lock written by the pre-upgrade lock format", () => {
    const root = temporaryRoot();
    const lock = join(root, "runtime.lock");
    const content = legacyLockMetadata(process.pid);
    writeFileSync(lock, content, {mode: 0o600});

    expect(() => withRuntimeFileLock(lock, policy, () => undefined))
      .toThrowError(/being changed by another process/u);
    expect(readFileSync(lock, "utf8")).toBe(content);
  });

  it("recovers current and pre-upgrade locks after their PID is reused", () => {
    const root = temporaryRoot();
    const currentLock = join(root, "current.lock");
    const legacyLock = join(root, "legacy.lock");
    const reusedPid = 4242;
    const oldToken = "a".repeat(64);
    const newToken = "b".repeat(64);
    const currentToken = "c".repeat(64);
    const createdAt = "2026-08-08T10:00:00.000Z";
    writeFileSync(
      currentLock,
      identifiedLockMetadata(reusedPid, oldToken, createdAt),
      {mode: 0o600},
    );
    writeFileSync(
      legacyLock,
      `${JSON.stringify({pid: reusedPid, created_at: createdAt})}\n`,
      {mode: 0o600},
    );
    const processIdentity = (pid: number) => pid === reusedPid
      ? {
        alive: true as const,
        token: newToken,
        started_at_ms: Date.parse("2026-08-08T11:00:00.000Z"),
      }
      : {
        alive: true as const,
        token: currentToken,
        started_at_ms: Date.parse("2026-08-08T09:00:00.000Z"),
      };
    const reclaimPolicy = {...policy, inspect_process: processIdentity};

    withRuntimeFileLock(currentLock, reclaimPolicy, () => undefined);
    withRuntimeFileLock(legacyLock, reclaimPolicy, () => undefined);

    expect(existsSync(currentLock)).toBe(false);
    expect(existsSync(legacyLock)).toBe(false);
  });

  it.runIf(process.platform !== "win32")(
    "never resolves process inspection through an injected PATH",
    () => {
      const root = temporaryRoot();
      const lock = join(root, "runtime.lock");
      const marker = join(root, "untrusted-ps-executed");
      const untrustedPs = join(root, "ps");
      writeFileSync(
        untrustedPs,
        `#!/bin/sh\nprintf 'executed' > ${JSON.stringify(marker)}\nexit 0\n`,
        {mode: 0o700},
      );
      chmodSync(untrustedPs, 0o700);
      const originalPath = process.env["PATH"];
      try {
        process.env["PATH"] = root;
        withRuntimeFileLock(lock, policy, () => undefined);
      } finally {
        if (originalPath === undefined) delete process.env["PATH"];
        else process.env["PATH"] = originalPath;
      }

      expect(existsSync(marker)).toBe(false);
    },
  );

  it("does not unlink a replacement lock created while the owner is finishing", () => {
    const root = temporaryRoot();
    const lock = join(root, "runtime.lock");
    const replacement = lockMetadata(process.pid, "replacement-runtime-lock");

    withRuntimeFileLock(lock, policy, () => {
      unlinkSync(lock);
      writeFileSync(lock, replacement, {mode: 0o600});
    });

    expect(readFileSync(lock, "utf8")).toBe(replacement);
  });

  it("does not reclaim a replacement inserted after the stale-lock ownership check", () => {
    const root = temporaryRoot();
    const lock = join(root, "runtime.lock");
    const stale = lockMetadata(exitedProcessId(), "stale-runtime-lock");
    const replacement = lockMetadata(process.pid, "replacement-runtime-lock");
    writeFileSync(lock, stale, {mode: 0o600});

    expect(() => withRuntimeFileLock(lock, {
      ...policy,
      fault_injector: (fault) => {
        if (fault.point !== "before-lock-reclaim") return;
        unlinkSync(lock);
        writeFileSync(lock, replacement, {mode: 0o600});
      },
    }, () => undefined)).toThrowError(/being changed by another process/u);

    expect(readFileSync(lock, "utf8")).toBe(replacement);
  });

  it("does not release a replacement inserted after the lock ownership check", () => {
    const root = temporaryRoot();
    const lock = join(root, "runtime.lock");
    const replacement = lockMetadata(process.pid, "replacement-runtime-lock");

    withRuntimeFileLock(lock, {
      ...policy,
      fault_injector: (fault) => {
        if (fault.point !== "before-lock-release") return;
        unlinkSync(lock);
        writeFileSync(lock, replacement, {mode: 0o600});
      },
    }, () => undefined);

    expect(readFileSync(lock, "utf8")).toBe(replacement);
  });

  it("rejects hard-linked lock ownership", () => {
    const root = temporaryRoot();
    const lock = join(root, "runtime.lock");
    writeFileSync(lock, lockMetadata(process.pid, "linked-runtime-lock"), {mode: 0o600});
    linkSync(lock, join(root, "runtime.lock.alias"));

    expect(() => withRuntimeFileLock(lock, policy, () => undefined))
      .toThrowError(/unsafe Runtime configuration lock/u);
  });

  it.runIf(process.platform !== "win32")(
    "rejects a group-writable lock parent",
    () => {
      const root = temporaryRoot();
      const lock = join(root, "runtime.lock");
      chmodSync(root, 0o770);

      expect(() => withRuntimeFileLock(lock, policy, () => undefined))
        .toThrowError(/unsafe Runtime configuration lock/u);
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects a symlinked acquisition-mutex database without touching its target",
    () => {
      const root = temporaryRoot();
      const lock = join(root, "runtime.lock");
      const mutex = `${lock}.mutex.db`;
      const external = join(root, "external.db");
      writeFileSync(external, "external-sentinel\n", {mode: 0o600});
      symlinkSync(external, mutex);

      expect(() => withRuntimeFileLock(lock, policy, () => undefined))
        .toThrowError(/unsafe file-lock mutex database/u);
      expect(readFileSync(external, "utf8")).toBe("external-sentinel\n");
      expect(existsSync(lock)).toBe(false);
    },
  );
});
