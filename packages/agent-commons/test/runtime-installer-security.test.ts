import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
  installClaudeRuntimeHooks,
  installClineRuntimeHooks,
  installCodexRuntimeHooks,
} from "../src/runtime-adapters/index.js";
import {
  ensureRuntimeOwnedDirectory,
  readRuntimeOwnedTextFile,
  recoverRuntimeFileTransaction,
  removeRuntimeOwnedTextFile,
  replaceRuntimeOwnedTextFile,
  type RuntimeInstallerFaultInjector,
  type RuntimeOwnedFilePolicy,
} from "../src/runtime-adapters/runtime-owned-file.js";

const temporaryDirectories: string[] = [];
const transactionManifest = ".commons-runtime-file-transaction.json";
const policy: RuntimeOwnedFilePolicy = {
  label: "test runtime file",
  unsafe_code: "unsafe_test_runtime_file",
  unreadable_code: "test_runtime_file_unreadable",
  concurrent_code: "test_runtime_file_concurrent",
  recovery_code: "test_runtime_file_recovery",
  unsupported_code: "test_runtime_file_unsupported",
};

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-installer-security-"));
  temporaryDirectories.push(root);
  return root;
}

function snapshot(path: string) {
  return readRuntimeOwnedTextFile(path, policy).snapshot;
}

function hiddenTransactions(parent: string): string[] {
  return readdirSync(parent).filter(
    (name) => name === transactionManifest || name.includes("runtime_tx_"),
  );
}

function throwingFault(point: Parameters<RuntimeInstallerFaultInjector>[0]["point"]) {
  return ((fault) => {
    if (fault.point === point) throw new Error(`injected ${point}`);
  }) satisfies RuntimeInstallerFaultInjector;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("cross-runtime owned-file transactions", () => {
  it("recovers a stale manifest before the next replacement", () => {
    const root = temporaryRoot();
    const parent = join(root, "runtime");
    const path = join(parent, "settings.json");
    ensureRuntimeOwnedDirectory(root, parent, policy);

    expect(() => replaceRuntimeOwnedTextFile({
      root,
      path,
      content: "first\n",
      mode: 0o600,
      expected: snapshot(path),
      policy,
      faultInjector: throwingFault("after-manifest-write"),
    })).toThrowError(/injected after-manifest-write/u);
    expect(existsSync(join(parent, transactionManifest))).toBe(true);
    expect(existsSync(path)).toBe(false);

    replaceRuntimeOwnedTextFile({
      root,
      path,
      content: "second\n",
      mode: 0o600,
      expected: snapshot(path),
      policy,
    });

    expect(readFileSync(path, "utf8")).toBe("second\n");
    expect(hiddenTransactions(parent)).toEqual([]);
  });

  it("rejects a forged manifest that tries to escape its transaction directory", () => {
    const root = temporaryRoot();
    const parent = join(root, "runtime");
    ensureRuntimeOwnedDirectory(root, parent, policy);
    const transactionId = `runtime_tx_${"a".repeat(32)}`;
    writeFileSync(join(parent, transactionManifest), `${JSON.stringify({
      version: 1,
      transaction_id: transactionId,
      operation: "remove",
      target_name: "..",
      temporary_name: null,
      quarantine_name: `...${transactionId}.previous`,
      expected: {state: "absent", digest: "absent"},
      next_digest: null,
      next_mode: null,
    })}\n`, {mode: 0o600});

    expect(() => recoverRuntimeFileTransaction(root, parent, policy))
      .toThrowError(/unable to recover/u);
    expect(existsSync(parent)).toBe(true);
  });

  it("rolls back before publish and finalizes an already published replacement", () => {
    const root = temporaryRoot();
    const parent = join(root, "runtime");
    const path = join(parent, "settings.json");
    ensureRuntimeOwnedDirectory(root, parent, policy);
    writeFileSync(path, "old\n", {mode: 0o600});

    expect(() => replaceRuntimeOwnedTextFile({
      root,
      path,
      content: "rolled-back\n",
      mode: 0o600,
      expected: snapshot(path),
      policy,
      faultInjector: throwingFault("after-quarantine"),
    })).toThrowError(/injected after-quarantine/u);
    expect(readFileSync(path, "utf8")).toBe("old\n");
    expect(hiddenTransactions(parent)).toEqual([]);

    expect(() => replaceRuntimeOwnedTextFile({
      root,
      path,
      content: "committed\n",
      mode: 0o600,
      expected: snapshot(path),
      policy,
      faultInjector: throwingFault("after-publish"),
    })).toThrowError(/injected after-publish/u);
    expect(readFileSync(path, "utf8")).toBe("committed\n");
    expect(hiddenTransactions(parent)).toEqual([]);
  });

  it("preserves a concurrent destination across replacement and removal races", () => {
    const root = temporaryRoot();
    const replaceParent = join(root, "replace");
    const replacePath = join(replaceParent, "hook.mjs");
    ensureRuntimeOwnedDirectory(root, replaceParent, policy);
    writeFileSync(replacePath, "owned-old\n", {mode: 0o600});

    expect(() => replaceRuntimeOwnedTextFile({
      root,
      path: replacePath,
      content: "owned-new\n",
      mode: 0o600,
      expected: snapshot(replacePath),
      policy,
      faultInjector: (fault) => {
        if (fault.point !== "before-commit-validation") return;
        unlinkSync(replacePath);
        writeFileSync(replacePath, "concurrent-replacement\n", {mode: 0o600});
      },
    })).toThrowError(/unable to recover|changed while Commons/u);
    expect(readFileSync(replacePath, "utf8")).toBe("concurrent-replacement\n");

    const removeParent = join(root, "remove");
    const removePath = join(removeParent, "hook.mjs");
    ensureRuntimeOwnedDirectory(root, removeParent, policy);
    writeFileSync(removePath, "owned-old\n", {mode: 0o600});
    expect(() => removeRuntimeOwnedTextFile({
      root,
      path: removePath,
      expected: snapshot(removePath),
      policy,
      faultInjector: (fault) => {
        if (fault.point !== "before-commit-validation") return;
        unlinkSync(removePath);
        writeFileSync(removePath, "concurrent-removal-replacement\n", {mode: 0o600});
      },
    })).toThrowError(/unable to recover|changed while Commons/u);
    expect(readFileSync(removePath, "utf8")).toBe("concurrent-removal-replacement\n");
  });

  it("rejects traversal, symlinks, hard links, unsafe modes, and replaced directories", () => {
    const root = temporaryRoot();
    const parent = join(root, "runtime");
    const path = join(parent, "hook.mjs");
    ensureRuntimeOwnedDirectory(root, parent, policy);
    writeFileSync(path, "owned\n", {mode: 0o600});

    expect(() => ensureRuntimeOwnedDirectory(root, join(root, "..", "escape"), policy))
      .toThrowError(/unsafe test runtime file/u);
    expect(() => replaceRuntimeOwnedTextFile({
      root,
      path: join(parent, "invalid-mode.mjs"),
      content: "owned\n",
      mode: 0o1000,
      expected: {state: "absent", digest: "absent"},
      policy,
    })).toThrowError(/unsafe test runtime file/u);
    expect(() => replaceRuntimeOwnedTextFile({
      root,
      path: join(parent, "oversized.mjs"),
      content: "x".repeat(1_048_577),
      mode: 0o600,
      expected: {state: "absent", digest: "absent"},
      policy,
    })).toThrowError(/unsafe test runtime file/u);

    const symlink = join(parent, "symlink.mjs");
    symlinkSync(path, symlink);
    expect(() => readRuntimeOwnedTextFile(symlink, policy))
      .toThrowError(/unsafe test runtime file/u);

    const hardLink = join(parent, "hard-link.mjs");
    linkSync(path, hardLink);
    expect(() => readRuntimeOwnedTextFile(path, policy))
      .toThrowError(/unsafe test runtime file/u);
    unlinkSync(hardLink);

    if (process.platform !== "win32") {
      chmodSync(path, 0o666);
      expect(() => readRuntimeOwnedTextFile(path, policy))
        .toThrowError(/unsafe test runtime file/u);
      chmodSync(path, 0o600);
    }

    expect(() => replaceRuntimeOwnedTextFile({
      root,
      path,
      content: "new\n",
      mode: 0o600,
      expected: snapshot(path),
      policy,
      faultInjector: (fault) => {
        if (fault.point !== "before-commit-validation") return;
        rmSync(parent, {recursive: true});
        mkdirSync(parent, {mode: 0o700});
        writeFileSync(join(parent, "sentinel"), "replacement-directory\n", {mode: 0o600});
      },
    })).toThrowError(/changed while Commons/u);
    expect(readFileSync(join(parent, "sentinel"), "utf8")).toBe("replacement-directory\n");
    expect(existsSync(path)).toBe(false);
  });

  it.runIf(typeof process.getuid === "function" && process.getuid() !== 0)(
    "rejects a runtime root owned by another user",
    () => {
      expect(() => ensureRuntimeOwnedDirectory("/usr", "/usr", policy))
        .toThrowError(/unsafe test runtime file/u);
    },
  );
});

describe("runtime installer protocol adoption", () => {
  it.each(["codex", "claude-code", "cline"] as const)(
    "%s recovers an injected write failure through the shared transaction",
    (runtime) => {
      const root = temporaryRoot();
      const home = join(root, "home");
      const config = join(root, "claude-config");
      const cline = join(root, "cline-config");
      const project = join(root, "project");
      mkdirSync(home, {recursive: true});
      mkdirSync(config, {recursive: true});
      mkdirSync(project, {recursive: true});
      const fault_injector = throwingFault("before-temporary-write");

      const install = (fault?: RuntimeInstallerFaultInjector) => {
        if (runtime === "codex") {
          return installCodexRuntimeHooks({
            home,
            project,
            scope: "user",
            command:
              "/opt/node /opt/commons.js --json runtime hook --target codex --managed-by commons-runtime-codex-v1",
            commandWindows:
              "powershell.exe -EncodedCommand fixture",
            ...(fault === undefined ? {} : {fault_injector: fault}),
          });
        }
        if (runtime === "claude-code") {
          return installClaudeRuntimeHooks({
            config,
            project,
            scope: "user",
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
            ...(fault === undefined ? {} : {fault_injector: fault}),
          });
        }
        return installClineRuntimeHooks({
          cline,
          project,
          scope: "user",
          ...createClineRuntimeHookCommand("/opt/node", "/opt/commons.js"),
          ...(fault === undefined ? {} : {fault_injector: fault}),
        });
      };

      expect(() => install(fault_injector)).toThrowError(/injected before-temporary-write/u);
      expect(install()).toMatchObject({configured: true, up_to_date: true});

      const runtimeParent = runtime === "codex"
        ? join(home, ".codex")
        : runtime === "claude-code"
          ? config
          : join(cline, "hooks");
      expect(hiddenTransactions(runtimeParent)).toEqual([]);
      expect(lstatSync(runtimeParent).isDirectory()).toBe(true);
    },
  );

  it.each(["codex", "claude-code", "cline"] as const)(
    "%s preserves a destination replaced during the final snapshot check",
    (runtime) => {
      const root = temporaryRoot();
      const home = join(root, "home");
      const config = join(root, "claude-config");
      const cline = join(root, "cline-config");
      const project = join(root, "project");
      mkdirSync(home, {recursive: true});
      mkdirSync(config, {recursive: true});
      mkdirSync(project, {recursive: true});

      const install = (entrypoint: string, fault?: RuntimeInstallerFaultInjector) => {
        if (runtime === "codex") {
          return installCodexRuntimeHooks({
            home,
            project,
            scope: "user",
            command:
              `/opt/node ${entrypoint} --json runtime hook --target codex --managed-by commons-runtime-codex-v1`,
            commandWindows: "powershell.exe -EncodedCommand fixture",
            ...(fault === undefined ? {} : {fault_injector: fault}),
          });
        }
        if (runtime === "claude-code") {
          return installClaudeRuntimeHooks({
            config,
            project,
            scope: "user",
            command: "/opt/node",
            args: [
              entrypoint,
              "--json",
              "runtime",
              "hook",
              "--target",
              "claude-code",
              "--managed-by",
              "commons-runtime-claude-v1",
            ],
            ...(fault === undefined ? {} : {fault_injector: fault}),
          });
        }
        return installClineRuntimeHooks({
          cline,
          project,
          scope: "user",
          ...createClineRuntimeHookCommand("/opt/node", entrypoint),
          ...(fault === undefined ? {} : {fault_injector: fault}),
        });
      };

      install("/opt/commons-v1.js");
      let replacedPath: string | null = null;
      const replacement = runtime === "cline"
        ? "// user-owned replacement\n"
        : '{"userOwnedReplacement":true}\n';
      expect(() => install("/opt/commons-v2.js", (fault) => {
        if (fault.point !== "before-commit-validation" || replacedPath !== null) return;
        replacedPath = fault.path;
        unlinkSync(fault.path);
        writeFileSync(fault.path, replacement, {mode: 0o600});
      })).toThrowError(/unable to recover|changed while Commons/u);

      expect(replacedPath).not.toBeNull();
      expect(readFileSync(replacedPath ?? "", "utf8")).toBe(replacement);
    },
  );
});
