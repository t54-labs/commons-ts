import Database from "better-sqlite3";
import {spawn, type ChildProcess} from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {openPrivateSqliteDatabase} from "../src/process/private-sqlite.js";

const temporaryDirectories: string[] = [];
const privateSqliteModuleUrl = new URL("../dist/process/private-sqlite.js", import.meta.url).href;

async function waitForOutput(
  child: ChildProcess,
  output: () => string,
  expected: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (output().includes(expected)) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`SQLite writer exited before ${expected}: ${output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for SQLite writer output: ${expected}`);
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-private-sqlite-test-"));
  temporaryDirectories.push(root);
  return root;
}

afterEach(() => {
  for (const root of temporaryDirectories.splice(0)) {
    rmSync(root, {force: true, recursive: true});
  }
});

describe("private SQLite path opening", () => {
  it("creates and verifies a private database and its WAL sidecars", () => {
    const root = temporaryRoot();
    const path = join(root, "state", "commons.db");
    const opened = openPrivateSqliteDatabase(path);
    opened.database.pragma("journal_mode = WAL");
    opened.database.exec("CREATE TABLE proof(value TEXT NOT NULL)");
    opened.database.prepare("INSERT INTO proof(value) VALUES(?)").run("safe");
    opened.verify();

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(opened.database.prepare("SELECT value FROM proof").pluck().get()).toBe("safe");
    opened.database.close();
  });

  it.runIf(process.platform !== "win32")(
    "preserves a live writer's WAL visibility when another guarded connection closes",
    async () => {
      const root = temporaryRoot();
      const path = join(root, "state", "commons.db");
      const source = `
        import {openPrivateSqliteDatabase} from ${JSON.stringify(privateSqliteModuleUrl)};
        const opened = openPrivateSqliteDatabase(process.env.COMMONS_TEST_DATABASE);
        opened.database.pragma("journal_mode = WAL");
        opened.database.exec("CREATE TABLE proof(value TEXT NOT NULL)");
        process.stdout.write("ready\\n");
        process.stdin.setEncoding("utf8");
        process.stdin.once("data", () => {
          opened.database.prepare("INSERT INTO proof(value) VALUES(?)").run("visible");
          process.stdout.write("written\\n");
          process.stdin.once("data", () => {
            opened.database.close();
            process.exit(0);
          });
        });
      `;
      const child = spawn(process.execPath, ["--input-type=module", "--eval", source], {
        env: {...process.env, COMMONS_TEST_DATABASE: path},
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exit = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => resolve(code));
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += String(chunk);
      });
      try {
        await waitForOutput(child, () => stdout, "ready");
        const observer = openPrivateSqliteDatabase(path);
        expect(observer.database.prepare("SELECT COUNT(*) FROM proof").pluck().get()).toBe(0);
        observer.database.close();

        child.stdin?.write("write\n");
        await waitForOutput(child, () => stdout, "written");
        const reader = openPrivateSqliteDatabase(path);
        try {
          expect(reader.database.prepare("SELECT value FROM proof").pluck().all()).toEqual([
            "visible",
          ]);
        } finally {
          reader.database.close();
        }
        child.stdin?.write("close\n");
        expect(await exit, stderr).toBe(0);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await exit;
        }
      }
    },
    20_000,
  );

  it.runIf(process.platform !== "win32")(
    "rejects database symlinks and hard links without touching their targets",
    () => {
      for (const kind of ["symlink", "hardlink"] as const) {
        const root = temporaryRoot();
        const parent = join(root, "state");
        const target = join(root, "target.txt");
        const path = join(parent, "commons.db");
        mkdirSync(parent, {mode: 0o700});
        writeFileSync(target, `${kind}-sentinel\n`, {mode: 0o600});
        if (kind === "symlink") symlinkSync(target, path);
        else linkSync(target, path);

        expect(() => openPrivateSqliteDatabase(path)).toThrowError(
          expect.objectContaining({code: "unsafe_sqlite_database_path"}),
        );
        expect(readFileSync(target, "utf8")).toBe(`${kind}-sentinel\n`);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects a pre-created symbolic WAL sidecar before opening the database",
    () => {
      const root = temporaryRoot();
      const parent = join(root, "state");
      const target = join(root, "target.txt");
      const path = join(parent, "commons.db");
      mkdirSync(parent, {mode: 0o700});
      writeFileSync(target, "wal-sentinel\n", {mode: 0o600});
      symlinkSync(target, `${path}-wal`);

      expect(() => openPrivateSqliteDatabase(path)).toThrowError(
        expect.objectContaining({code: "unsafe_sqlite_database_path"}),
      );
      expect(readFileSync(target, "utf8")).toBe("wal-sentinel\n");
    },
  );

  it.runIf(process.platform !== "win32")(
    "fails closed when the database parent is replaced after open",
    () => {
      const root = temporaryRoot();
      const parent = join(root, "state");
      const movedParent = join(root, "state-original");
      const path = join(parent, "commons.db");
      const opened = openPrivateSqliteDatabase(path);
      opened.database.exec("CREATE TABLE proof(value TEXT NOT NULL)");

      renameSync(parent, movedParent);
      mkdirSync(parent, {mode: 0o700});
      expect(() => opened.verify()).toThrowError(
        expect.objectContaining({code: "unsafe_sqlite_database_path"}),
      );
      opened.database.close();
    },
  );

  it.runIf(process.platform !== "win32")(
    "normalizes an owned database mode only after link validation",
    () => {
      const root = temporaryRoot();
      const parent = join(root, "state");
      const path = join(parent, "commons.db");
      mkdirSync(parent, {mode: 0o700});
      const setup = new Database(path);
      setup.exec("CREATE TABLE proof(value TEXT NOT NULL)");
      setup.close();
      chmodSync(path, 0o644);

      const opened = openPrivateSqliteDatabase(path);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      opened.database.close();
    },
  );
});
