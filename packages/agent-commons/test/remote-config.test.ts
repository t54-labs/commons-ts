import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, createRemoteConfigStore} from "../src/config/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-remote-config-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

interface RemoteConfigWorker {
  ready: Promise<void>;
  done: Promise<void>;
  worker: Worker;
}

function runRemoteConfigWorker(
  home: string,
  index: number,
  gate: SharedArrayBuffer,
): RemoteConfigWorker {
  const source = String.raw`
    const {parentPort, workerData} = require("node:worker_threads");
    void (async () => {
      const {createCommonsPaths, createRemoteConfigStore} = await import(workerData.moduleUrl);
      const store = createRemoteConfigStore({
        paths: createCommonsPaths({COMMONS_HOME: workerData.home}),
        environment: {},
      });
      parentPort.postMessage("ready");
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      store.add({
        name: "remote-" + String(workerData.index),
        url: "https://relay-" + String(workerData.index) + ".example.test",
      });
      parentPort.postMessage("done");
    })().catch((error) => {
      throw error;
    });
  `;
  const worker = new Worker(source, {
    eval: true,
    workerData: {
      moduleUrl: new URL("../dist/config/index.js", import.meta.url).href,
      home,
      index,
      gate,
    },
  });
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const done = new Promise<void>((resolve, reject) => {
    worker.on("message", (message: unknown) => {
      if (message === "ready") resolveReady();
      if (message === "done") resolve();
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`remote config worker exited with ${code}`));
    });
  });
  return {ready, done, worker};
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("remote configuration", () => {
  it("loads an empty configuration without creating Commons state", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createRemoteConfigStore({paths, environment: {}});

    expect(store.load()).toEqual({remotes: {}});
    expect(existsSync(paths.home)).toBe(false);
  });

  it("persists a remote without storing its secret", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createRemoteConfigStore({paths, environment: {TEAM_RELAY_TOKEN: "secret"}});

    expect(
      store.add({
        name: "team",
        url: "https://commons.example.test/",
        tokenEnv: "TEAM_RELAY_TOKEN",
        project: "platform-api",
      }),
    ).toEqual({
      ok: true,
      name: "team",
      url: "https://commons.example.test",
      token_env: "TEAM_RELAY_TOKEN",
      token_file: null,
      project: "platform-api",
    });
    expect(store.get("team")).toEqual({
      url: "https://commons.example.test",
      token_env: "TEAM_RELAY_TOKEN",
      project: "platform-api",
    });
    expect(store.tokenFor(store.get("team"))).toBe("secret");
    expect(store.tokenForConsole(store.get("team"))).toBe("secret");
    expect(readFileSync(paths.remotes, "utf8")).not.toContain("secret");
    expect(statSync(paths.remotes).mode & 0o777).toBe(0o600);
  });

  it("loads a Python-created config and accepts a private token file", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const tokenFile = join(root, "relay.token");
    writeFileSync(tokenFile, "file-secret\n", {mode: 0o600});
    mkdirSync(paths.home, {mode: 0o700, recursive: true});
    writeFileSync(
      paths.remotes,
      `${JSON.stringify(
        {
          remotes: {
            default: {
              project: "fixture",
              token_env: "COMMONS_RELAY_TOKEN",
              token_file: tokenFile,
              url: "http://127.0.0.1:8766",
            },
          },
        },
        null,
        2,
      )}\n`,
      {mode: 0o600},
    );

    const reloaded = createRemoteConfigStore({paths, environment: {}});
    expect(reloaded.get()).toEqual({
      project: "fixture",
      token_env: "COMMONS_RELAY_TOKEN",
      token_file: tokenFile,
      url: "http://127.0.0.1:8766",
    });
    expect(reloaded.tokenFor(reloaded.get("default"))).toBe("file-secret");
  });

  it("prefers the configured environment token over a token file", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const tokenFile = join(root, "relay.token");
    writeFileSync(tokenFile, "file-secret\n", {mode: 0o600});
    const store = createRemoteConfigStore({
      paths,
      environment: {TEAM_RELAY_TOKEN: "environment-secret"},
    });

    expect(
      store.tokenFor({
        url: "http://127.0.0.1:8766",
        token_env: "TEAM_RELAY_TOKEN",
        token_file: tokenFile,
      }),
    ).toBe("environment-secret");
  });

  it.runIf(process.platform !== "win32")("reads a private system-managed token symlink", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const target = join(root, "mounted-relay.token");
    const tokenFile = join(root, "relay.token");
    writeFileSync(target, "mounted-secret\n", {mode: 0o600});
    symlinkSync(target, tokenFile);
    const store = createRemoteConfigStore({paths, environment: {}});

    expect(store.tokenFor({
      url: "http://127.0.0.1:8766",
      token_env: "MISSING_TOKEN",
      token_file: tokenFile,
    })).toBe("mounted-secret");
  });

  it("keeps an explicitly split Console token separate from the Relay token", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createRemoteConfigStore({
      paths,
      environment: {
        TEAM_RELAY_TOKEN: "relay-secret",
        TEAM_CONSOLE_TOKEN: "console-secret",
      },
    });

    expect(
      store.add({
        name: "team",
        url: "https://commons.example.test",
        tokenEnv: "TEAM_RELAY_TOKEN",
        consoleTokenEnv: "TEAM_CONSOLE_TOKEN",
        project: "platform-api",
      }),
    ).toMatchObject({
      console_token_env: "TEAM_CONSOLE_TOKEN",
      console_token_file: null,
    });
    const remote = store.get("team");
    expect(store.tokenFor(remote)).toBe("relay-secret");
    expect(store.tokenForConsole(remote)).toBe("console-secret");
    const saved = readFileSync(paths.remotes, "utf8");
    expect(saved).not.toContain("relay-secret");
    expect(saved).not.toContain("console-secret");
  });

  it("preserves every remote during concurrent process writes", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const workers = Array.from({length: 12}, (_, index) =>
      runRemoteConfigWorker(home, index, gate),
    );
    try {
      await Promise.all(workers.map((worker) => worker.ready));
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0, workers.length);
      await Promise.all(workers.map((worker) => worker.done));
    } finally {
      await Promise.allSettled(workers.map((worker) => worker.worker.terminate()));
    }

    const paths = createCommonsPaths({COMMONS_HOME: home});
    const remotes = createRemoteConfigStore({paths, environment: {}}).load().remotes;
    expect(Object.keys(remotes).toSorted()).toEqual(
      Array.from({length: workers.length}, (_, index) => `remote-${String(index)}`).toSorted(),
    );
    expect(statSync(paths.remotes).mode & 0o777).toBe(0o600);
    expect(statSync(join(paths.state, "configuration-mutex.db")).mode & 0o777).toBe(0o600);
  }, 30_000);

  it("rejects broad token-file permissions and missing token sources", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const tokenFile = join(root, "relay.token");
    writeFileSync(tokenFile, "unsafe-secret\n", {mode: 0o600});
    chmodSync(tokenFile, 0o644);
    const store = createRemoteConfigStore({paths, environment: {}});
    const remote = {
      url: "http://127.0.0.1:8766",
      token_env: "MISSING_TOKEN",
      token_file: tokenFile,
    };

    expect(() => store.tokenFor(remote)).toThrowError(
      expect.objectContaining({code: "relay_token_permissions_unsafe"}),
    );
    expect(() =>
      store.tokenFor({url: remote.url, token_env: "MISSING_TOKEN"}),
    ).toThrowError(expect.objectContaining({code: "relay_token_unavailable"}));
  });

  it("rejects oversized configuration and token files before parsing them", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    mkdirSync(paths.home, {mode: 0o700, recursive: true});
    writeFileSync(paths.remotes, "", {mode: 0o600});
    truncateSync(paths.remotes, 1_048_576 + 1);
    const store = createRemoteConfigStore({paths, environment: {}});
    expect(() => store.load()).toThrowError(
      expect.objectContaining({code: "remote_config_too_large"}),
    );

    rmSync(paths.remotes);
    const tokenFile = join(root, "oversized.token");
    writeFileSync(tokenFile, "", {mode: 0o600});
    truncateSync(tokenFile, 16 * 1_024 + 1);
    expect(() => store.tokenFor({
      url: "http://127.0.0.1:8766",
      token_env: "MISSING_TOKEN",
      token_file: tokenFile,
    })).toThrowError(expect.objectContaining({code: "relay_token_file_too_large"}));
  });
});
