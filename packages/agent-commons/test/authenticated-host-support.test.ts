import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  assertTreeOmitsPrivateCredential,
  copyPrivateCredential,
  copyPrivateExecutable,
  drainProcessGroup,
  isolatedHostEnvironment,
  processGroupExists,
  removePrivateCredentialCopy,
  runBoundedHostProcess,
} from "../src/testing/authenticated-host-support.js";

const roots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-authenticated-host-support-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, {force: true, recursive: true});
});

describe("authenticated host support", () => {
  it("copies only a private single-link credential into a new 0600 file", () => {
    const root = temporaryRoot();
    const source = join(root, "source.json");
    const destination = join(root, "isolated", "auth.json");
    writeFileSync(source, "{\"fixture\":true}\n", {mode: 0o600});

    const copy = copyPrivateCredential(source, destination);
    expect(copy).toMatchObject({
      bytes: 17,
      destination,
      device: expect.any(Number),
      inode: expect.any(Number),
    });
    expect(readFileSync(destination, "utf8")).toBe("{\"fixture\":true}\n");
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "isolated")).mode & 0o777).toBe(0o700);
    removePrivateCredentialCopy(copy);
    expect(() => statSync(destination)).toThrow();
  });

  it("refuses to report credential cleanup while another hard link retains the inode", () => {
    const root = temporaryRoot();
    const source = join(root, "source.json");
    const destination = join(root, "isolated", "auth.json");
    const retained = join(root, "retained.json");
    writeFileSync(source, "fixture", {mode: 0o600});
    const copy = copyPrivateCredential(source, destination);
    linkSync(destination, retained);
    expect(() => removePrivateCredentialCopy(copy)).toThrow(/identity changed/u);
    unlinkSync(retained);
    removePrivateCredentialCopy(copy);
  });

  it("rejects symlinked, hard-linked, and broadly readable credential sources", () => {
    const root = temporaryRoot();
    const source = join(root, "source.json");
    writeFileSync(source, "fixture", {mode: 0o600});
    const symlink = join(root, "symlink.json");
    symlinkSync(source, symlink);
    expect(() => copyPrivateCredential(symlink, join(root, "copy-symlink.json"))).toThrow();

    const hardlink = join(root, "hardlink.json");
    linkSync(source, hardlink);
    expect(() => copyPrivateCredential(source, join(root, "copy-hardlink.json"))).toThrow(
      /hard links/u,
    );

    const broad = join(root, "broad.json");
    writeFileSync(broad, "fixture", {mode: 0o644});
    expect(() => copyPrivateCredential(broad, join(root, "copy-broad.json"))).toThrow(
      /group or other/u,
    );
  });

  it("rejects an exact package tree that contains the selected credential bytes", () => {
    const root = temporaryRoot();
    const source = join(root, "auth.json");
    const cleanTree = join(root, "clean-package");
    const leakedTree = join(root, "leaked-package");
    writeFileSync(source, "{\"fixture-secret\":true}\n", {mode: 0o600});
    mkdirSync(cleanTree);
    mkdirSync(leakedTree);
    writeFileSync(join(cleanTree, "package.js"), "export const ok = true;\n", {mode: 0o600});
    writeFileSync(
      join(leakedTree, "package.js"),
      `prefix ${readFileSync(source, "utf8")} suffix`,
      {mode: 0o600},
    );
    expect(() => assertTreeOmitsPrivateCredential(source, leakedTree)).toThrow(/contains/u);
    expect(() => assertTreeOmitsPrivateCredential(source, cleanTree)).not.toThrow();
  });

  it("inherits only the bounded network and terminal environment allowlist", () => {
    expect(isolatedHostEnvironment({
      HOME: "/secret-home",
      LANG: "en_US.UTF-8",
      OPENAI_API_KEY: "must-not-survive",
      HTTPS_PROXY: "http://proxy.invalid",
      COMMONS_RELAY_TOKEN: "must-not-survive",
    }, {
      HOME: "/isolated-home",
      PATH: "/isolated-bin:/usr/bin:/bin",
    })).toEqual({
      HOME: "/isolated-home",
      HTTPS_PROXY: "http://proxy.invalid",
      LANG: "en_US.UTF-8",
      PATH: "/isolated-bin:/usr/bin:/bin",
    });
  });

  it("pins an executable into a private immutable copy before credentials are exposed", () => {
    const root = temporaryRoot();
    const source = join(root, "host");
    const destination = join(root, "private-bin", "host");
    writeFileSync(source, "#!/bin/sh\nexit 0\n", {mode: 0o700});
    const copy = copyPrivateExecutable(source, destination);
    expect(copy).toMatchObject({
      bytes: 17,
      destination,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(readFileSync(destination, "utf8")).toBe("#!/bin/sh\nexit 0\n");
    expect(statSync(destination).mode & 0o777).toBe(0o500);

    const writable = join(root, "writable-host");
    writeFileSync(writable, "#!/bin/sh\nexit 0\n", {mode: 0o700});
    chmodSync(writable, 0o722);
    expect(() => copyPrivateExecutable(writable, join(root, "copy-writable"))).toThrow(
      /group- or world-writable/u,
    );
  });

  it("terminates a host process that exceeds its bounded output", async () => {
    await expect(runBoundedHostProcess(process.execPath, [
      "-e",
      "process.on('SIGTERM',()=>{}); process.stdout.write('x'.repeat(4096)); setInterval(()=>{},1000)",
    ], {
      cwd: temporaryRoot(),
      environment: {PATH: process.env["PATH"]},
      maximumOutputBytes: 1_024,
      terminationGraceMilliseconds: 100,
      timeoutMilliseconds: 5_000,
    })).rejects.toThrow(/output_limit/u);
  });

  it.skipIf(process.platform === "win32")(
    "drains descendants that remain after an authenticated host group leader exits",
    async () => {
      const leader = spawn(process.execPath, [
        "-e",
        [
          "const {spawn}=require('node:child_process');",
          "const child=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});",
          "child.unref();",
          "setTimeout(()=>process.exit(0),50);",
        ].join(""),
      ], {
        cwd: temporaryRoot(),
        detached: true,
        stdio: "ignore",
      });
      const processGroupId = leader.pid;
      expect(processGroupId).toBeTypeOf("number");
      try {
        await new Promise<void>((resolvePromise, reject) => {
          leader.once("error", reject);
          leader.once("exit", () => resolvePromise());
        });
        expect(processGroupExists(processGroupId ?? 0)).toBe(true);
        await drainProcessGroup(processGroupId ?? 0);
        expect(processGroupExists(processGroupId ?? 0)).toBe(false);
      } finally {
        if (processGroupId !== undefined && processGroupExists(processGroupId)) {
          await drainProcessGroup(processGroupId);
        }
      }
    },
  );
});
import {spawn} from "node:child_process";
