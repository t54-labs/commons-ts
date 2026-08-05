import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {homedir} from "node:os";
import {basename, dirname, join} from "node:path";
import {CommonsError, RemoteClientError} from "../contracts/index.js";
import {prettyJson} from "../core/index.js";
import {isPermissionError} from "./filesystem.js";
import type {CommonsEnvironment, CommonsPaths} from "./paths.js";
import {ensureBaseDirectories} from "./paths.js";

export interface RemoteDefinition {
  url: string;
  token_env?: string;
  token_file?: string;
  console_token_env?: string;
  console_token_file?: string;
  project?: string;
}

export interface RemoteConfiguration {
  remotes: Record<string, RemoteDefinition>;
}

export interface AddRemoteInput {
  name: string;
  url: string;
  tokenEnv?: string;
  tokenFile?: string;
  consoleTokenEnv?: string;
  consoleTokenFile?: string;
  project?: string;
}

export interface AddRemoteResult {
  ok: true;
  name: string;
  url: string;
  token_env: string;
  token_file: string | null;
  console_token_env?: string;
  console_token_file?: string | null;
  project: string | null;
}

export interface RemoteConfigStoreOptions {
  paths: CommonsPaths;
  environment?: CommonsEnvironment;
  processId?: number;
  platform?: NodeJS.Platform;
}

export interface RemoteConfigStore {
  load(): RemoteConfiguration;
  add(input: AddRemoteInput): AddRemoteResult;
  get(name?: string): RemoteDefinition;
  tokenFor(remote: RemoteDefinition): string;
  tokenForConsole(remote: RemoteDefinition): string;
}

function expandUser(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRemote(value: unknown, name: string, path: string): RemoteDefinition {
  if (!isRecord(value) || typeof value["url"] !== "string" || !value["url"]) {
    throw new CommonsError(`invalid remote config: ${path}`, {
      details: {remote: name},
    });
  }
  return {
    url: value["url"],
    ...(typeof value["token_env"] === "string" ? {token_env: value["token_env"]} : {}),
    ...(typeof value["token_file"] === "string" ? {token_file: value["token_file"]} : {}),
    ...(typeof value["console_token_env"] === "string"
      ? {console_token_env: value["console_token_env"]}
      : {}),
    ...(typeof value["console_token_file"] === "string"
      ? {console_token_file: value["console_token_file"]}
      : {}),
    ...(typeof value["project"] === "string" ? {project: value["project"]} : {}),
  };
}

export function createRemoteConfigStore(options: RemoteConfigStoreOptions): RemoteConfigStore {
  const environment = options.environment ?? process.env;
  const processId = options.processId ?? process.pid;
  const platform = options.platform ?? process.platform;

  function load(): RemoteConfiguration {
    ensureBaseDirectories(options.paths);
    if (!existsSync(options.paths.remotes)) return {remotes: {}};
    let payload: unknown;
    try {
      payload = JSON.parse(readFileSync(options.paths.remotes, "utf8"));
    } catch (error: unknown) {
      throw new CommonsError(`invalid remote config: ${options.paths.remotes}`, {cause: error});
    }
    if (!isRecord(payload)) throw new CommonsError(`invalid remote config: ${options.paths.remotes}`);
    const source = payload["remotes"];
    if (source !== undefined && !isRecord(source)) {
      throw new CommonsError(`invalid remote config: ${options.paths.remotes}`);
    }
    const remotes = Object.fromEntries(
      Object.entries(source ?? {}).map(([name, value]) => [
        name,
        parseRemote(value, name, options.paths.remotes),
      ]),
    );
    return {remotes};
  }

  function save(configuration: RemoteConfiguration): void {
    ensureBaseDirectories(options.paths);
    const temporary = join(
      dirname(options.paths.remotes),
      `.${basename(options.paths.remotes)}.${processId}.tmp`,
    );
    try {
      writeFileSync(temporary, `${prettyJson(configuration)}\n`, {encoding: "utf8", mode: 0o600});
      try {
        chmodSync(temporary, 0o600);
      } catch (error: unknown) {
        if (!isPermissionError(error)) throw error;
      }
      renameSync(temporary, options.paths.remotes);
    } finally {
      rmSync(temporary, {force: true});
    }
  }

  function add(input: AddRemoteInput): AddRemoteResult {
    if (!input.name) throw new CommonsError("remote name is required");
    if (!input.url) throw new CommonsError("remote url is required");
    const configuration = load();
    const tokenEnv = input.tokenEnv ?? "COMMONS_RELAY_TOKEN";
    const url = input.url.replace(/\/+$/u, "");
    const tokenFile = input.tokenFile ? expandUser(input.tokenFile) : null;
    const hasConsoleToken =
      input.consoleTokenEnv !== undefined || input.consoleTokenFile !== undefined;
    const consoleTokenEnv = hasConsoleToken
      ? (input.consoleTokenEnv ?? "COMMONS_CONSOLE_TOKEN")
      : null;
    const consoleTokenFile = input.consoleTokenFile ? expandUser(input.consoleTokenFile) : null;
    configuration.remotes[input.name] = {
      url,
      token_env: tokenEnv,
      ...(input.project ? {project: input.project} : {}),
      ...(tokenFile ? {token_file: tokenFile} : {}),
      ...(consoleTokenEnv ? {console_token_env: consoleTokenEnv} : {}),
      ...(consoleTokenFile ? {console_token_file: consoleTokenFile} : {}),
    };
    save(configuration);
    return {
      ok: true,
      name: input.name,
      url,
      token_env: tokenEnv,
      token_file: tokenFile,
      ...(consoleTokenEnv === null
        ? {}
        : {console_token_env: consoleTokenEnv, console_token_file: consoleTokenFile}),
      project: input.project ?? null,
    };
  }

  function get(name = "default"): RemoteDefinition {
    const remote = load().remotes[name];
    if (!remote) throw new CommonsError(`unknown remote: ${name}`);
    return {...remote};
  }

  function credentialFor(
    tokenEnvironment: string,
    tokenFile: string | undefined,
    kind: "relay" | "console",
  ): string {
    const environmentToken = environment[tokenEnvironment];
    if (environmentToken) return environmentToken;
    if (tokenFile) {
      const path = expandUser(tokenFile);
      let metadata;
      try {
        metadata = statSync(path);
      } catch (error: unknown) {
        throw new CommonsError(`${kind} token file cannot be read: ${path}`, {cause: error});
      }
      if (platform !== "win32" && (metadata.mode & 0o077) !== 0) {
        throw new RemoteClientError(`${kind} token file permissions are too broad: ${path}`, {
          code: `${kind}_token_permissions_unsafe`,
          details: {token_file: path, mode: `0o${(metadata.mode & 0o777).toString(8)}`},
          remediation: `chmod 600 "${path}"`,
        });
      }
      let token: string;
      try {
        token = readFileSync(path, "utf8").trim();
      } catch (error: unknown) {
        throw new CommonsError(`${kind} token file cannot be read: ${path}`, {cause: error});
      }
      if (token) return token;
    }
    throw new RemoteClientError(
      `${kind} token is not available; set ${tokenEnvironment} or configure a token file`,
      {
        code: `${kind}_token_unavailable`,
        remediation: `Set ${tokenEnvironment} or configure --${kind === "relay" ? "token" : "console-token"}-file for this remote.`,
      },
    );
  }

  function tokenFor(remote: RemoteDefinition): string {
    return credentialFor(
      remote.token_env || "COMMONS_RELAY_TOKEN",
      remote.token_file,
      "relay",
    );
  }

  function tokenForConsole(remote: RemoteDefinition): string {
    if (!remote.console_token_env && !remote.console_token_file) return tokenFor(remote);
    return credentialFor(
      remote.console_token_env || "COMMONS_CONSOLE_TOKEN",
      remote.console_token_file,
      "console",
    );
  }

  return {load, add, get, tokenFor, tokenForConsole};
}
