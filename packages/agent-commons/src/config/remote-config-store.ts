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
  project?: string;
}

export interface AddRemoteResult {
  ok: true;
  name: string;
  url: string;
  token_env: string;
  token_file: string | null;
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
    configuration.remotes[input.name] = {
      url,
      token_env: tokenEnv,
      ...(input.project ? {project: input.project} : {}),
      ...(tokenFile ? {token_file: tokenFile} : {}),
    };
    save(configuration);
    return {
      ok: true,
      name: input.name,
      url,
      token_env: tokenEnv,
      token_file: tokenFile,
      project: input.project ?? null,
    };
  }

  function get(name = "default"): RemoteDefinition {
    const remote = load().remotes[name];
    if (!remote) throw new CommonsError(`unknown remote: ${name}`);
    return {...remote};
  }

  function tokenFor(remote: RemoteDefinition): string {
    const tokenEnvironment = remote.token_env || "COMMONS_RELAY_TOKEN";
    const environmentToken = environment[tokenEnvironment];
    if (environmentToken) return environmentToken;
    if (remote.token_file) {
      const path = expandUser(remote.token_file);
      let metadata;
      try {
        metadata = statSync(path);
      } catch (error: unknown) {
        throw new CommonsError(`relay token file cannot be read: ${path}`, {cause: error});
      }
      if (platform !== "win32" && (metadata.mode & 0o077) !== 0) {
        throw new RemoteClientError(`relay token file permissions are too broad: ${path}`, {
          code: "relay_token_permissions_unsafe",
          details: {token_file: path, mode: `0o${(metadata.mode & 0o777).toString(8)}`},
          remediation: `chmod 600 "${path}"`,
        });
      }
      let token: string;
      try {
        token = readFileSync(path, "utf8").trim();
      } catch (error: unknown) {
        throw new CommonsError(`relay token file cannot be read: ${path}`, {cause: error});
      }
      if (token) return token;
    }
    throw new RemoteClientError(
      `relay token is not available; set ${tokenEnvironment} or configure a token file`,
      {
        code: "relay_token_unavailable",
        remediation: `Set ${tokenEnvironment} or configure --token-file for this remote.`,
      },
    );
  }

  return {load, add, get, tokenFor};
}
