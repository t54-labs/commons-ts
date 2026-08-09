import Database from "better-sqlite3";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {afterEach, describe, expect, it} from "vitest";

const fixtureRoot = new URL("../../../compatibility/fixtures/sqlite/", import.meta.url);
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-sqlite-spike-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runAcquireWorker(databasePath: string, holder: string): Promise<string> {
  const source = String.raw`
    const Database = require("better-sqlite3");
    const {parentPort, workerData} = require("node:worker_threads");
    const database = new Database(workerData.databasePath);
    database.pragma("busy_timeout = 5000");
    const acquire = database.transaction(() => {
      const active = database.prepare(
        "SELECT holder FROM lease_spike WHERE resource = ?"
      ).get("deploy-slot:fixture/staging");
      if (active) return "denied";
      database.prepare(
        "INSERT INTO lease_spike(resource, holder) VALUES(?, ?)"
      ).run("deploy-slot:fixture/staging", workerData.holder);
      return "acquired";
    });
    try {
      parentPort.postMessage(acquire.immediate());
    } finally {
      database.close();
    }
  `;

  return new Promise((resolve, reject) => {
    const worker = new Worker(source, {
      eval: true,
      workerData: {databasePath, holder},
    });
    worker.once("message", (message: unknown) => resolve(String(message)));
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`lease worker exited with ${code}`));
    });
  });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("better-sqlite3 compatibility spike", () => {
  it.each(["current-local.sql", "current-relay.sql"])(
    "opens the Python %s schema with required pragmas",
    (fixtureName) => {
      const directory = makeTemporaryDirectory();
      const database = new Database(join(directory, `${fixtureName}.db`));
      const schema = readFileSync(new URL(fixtureName, fixtureRoot), "utf8");

      database.exec(schema);
      database.pragma("foreign_keys = ON");
      database.pragma("busy_timeout = 5000");

      expect(database.pragma("journal_mode = WAL", {simple: true})).toBe("wal");
      expect(database.pragma("foreign_keys", {simple: true})).toBe(1);
      expect(database.pragma("busy_timeout", {simple: true})).toBe(5_000);

      const tableCount = database
        .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'")
        .get() as {count: number};
      expect(tableCount.count).toBeGreaterThan(10);
      database.close();
    },
  );

  it("closes local and Relay database handles before returning ownership", () => {
    const directory = makeTemporaryDirectory();
    for (const name of ["local", "relay"] as const) {
      const database = new Database(join(directory, `${name}.db`));
      database.exec("CREATE TABLE evidence(value TEXT NOT NULL); INSERT INTO evidence VALUES('ok');");
      expect(database.prepare("SELECT value FROM evidence").pluck().get()).toBe("ok");
      database.close();
      expect(() => database.prepare("SELECT value FROM evidence").pluck().get()).toThrow();
    }
  });

  it("creates a consistent backup that can be reopened", async () => {
    const directory = makeTemporaryDirectory();
    const sourcePath = join(directory, "source.db");
    const backupPath = join(directory, "backup.db");
    const source = new Database(sourcePath);
    source.exec("CREATE TABLE evidence(value TEXT NOT NULL); INSERT INTO evidence VALUES('fixture');");

    await source.backup(backupPath);
    source.close();

    const backup = new Database(backupPath, {readonly: true});
    expect(backup.prepare("SELECT value FROM evidence").pluck().get()).toBe("fixture");
    expect(backup.pragma("integrity_check", {simple: true})).toBe("ok");
    backup.close();
  });

  it("allows exactly one winner for a concurrent immediate lease transaction", async () => {
    const directory = makeTemporaryDirectory();
    const databasePath = join(directory, "lease-race.db");
    const setup = new Database(databasePath);
    setup.pragma("journal_mode = WAL");
    setup.exec("CREATE TABLE lease_spike(resource TEXT PRIMARY KEY, holder TEXT NOT NULL)");
    setup.close();

    const results = await Promise.all([
      runAcquireWorker(databasePath, "fixture-agent-a"),
      runAcquireWorker(databasePath, "fixture-agent-b"),
    ]);

    expect(results.toSorted()).toEqual(["acquired", "denied"]);
    const verification = new Database(databasePath, {readonly: true});
    expect(verification.prepare("SELECT COUNT(*) FROM lease_spike").pluck().get()).toBe(1);
    verification.close();
  });
});
