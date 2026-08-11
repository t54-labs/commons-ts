import {readFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
// @ts-expect-error The repository-owned M7 harness is an intentionally untyped Node module.
import {resolveCandidateRuntimeEnvironment} from "../../../scripts/m7-evidence.mjs";

type CliCommandManifest = import("../src/cli/manifest.js").CliCommandManifest;
type CreateFilesystemBoard = typeof import("../src/board/index.js").createFilesystemBoard;
type CreateRelayClient = typeof import("../src/client/index.js").createRelayClient;
type RunCli = typeof import("../src/cli/index.js").runCli;
type CreateCommonsPaths = typeof import("../src/config/index.js").createCommonsPaths;
type CreateIdentityProfileStore = typeof import("../src/config/index.js").createIdentityProfileStore;
type CreateRemoteConfigStore = typeof import("../src/config/index.js").createRemoteConfigStore;
type RenderDoctorReport = typeof import("../src/diagnostics/index.js").renderDoctorReport;
type CreateLocalCoordinator = typeof import("../src/local/index.js").createLocalCoordinator;
type CreateRelayServer = typeof import("../src/relay/index.js").createRelayServer;
type OpenLocalStore = typeof import("../src/storage/index.js").openLocalStore;
type OpenRemoteSubscriptionStore = typeof import("../src/storage/index.js").openRemoteSubscriptionStore;
type ResolveSqliteBackupGeneration = typeof import("../src/storage/index.js").resolveSqliteBackupGeneration;

interface ResolvedRuntime {
  candidate: boolean;
  commandManifest: string;
  packageRoot: string;
  typescriptCli: string;
}

const sourcePackageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runtime = resolveCandidateRuntimeEnvironment(
  process.env,
  sourcePackageRoot,
) as ResolvedRuntime;
const candidateModule = async <T>(path: string): Promise<T> => import(
  pathToFileURL(join(runtime.packageRoot, "dist", path)).href
) as Promise<T>;
const loadCandidateModules = async () => {
  const [board, client, cli, config, diagnostics, local, relay, storage] = await Promise.all([
    candidateModule<{createFilesystemBoard: CreateFilesystemBoard}>("board/index.js"),
    candidateModule<{createRelayClient: CreateRelayClient}>("client/index.js"),
    candidateModule<{runCli: RunCli}>("cli/index.js"),
    candidateModule<{
      createCommonsPaths: CreateCommonsPaths;
      createIdentityProfileStore: CreateIdentityProfileStore;
      createRemoteConfigStore: CreateRemoteConfigStore;
    }>("config/index.js"),
    candidateModule<{renderDoctorReport: RenderDoctorReport}>("diagnostics/index.js"),
    candidateModule<{createLocalCoordinator: CreateLocalCoordinator}>("local/index.js"),
    candidateModule<{createRelayServer: CreateRelayServer}>("relay/index.js"),
    candidateModule<{
      openLocalStore: OpenLocalStore;
      openRemoteSubscriptionStore: OpenRemoteSubscriptionStore;
      resolveSqliteBackupGeneration: ResolveSqliteBackupGeneration;
    }>("storage/index.js"),
  ]);
  return {board, client, cli, config, diagnostics, local, relay, storage};
};
const loadSourceModules = async () => {
  const [board, client, cli, config, diagnostics, local, manifest, relay, storage] =
    await Promise.all([
      import("../src/board/index.js"),
      import("../src/client/index.js"),
      import("../src/cli/index.js"),
      import("../src/config/index.js"),
      import("../src/diagnostics/index.js"),
      import("../src/local/index.js"),
      import("../src/cli/manifest.js"),
      import("../src/relay/index.js"),
      import("../src/storage/index.js"),
    ]);
  return {board, client, cli, config, diagnostics, local, manifest, relay, storage};
};
const modules = runtime.candidate
  ? await loadCandidateModules()
  : await loadSourceModules();
const {board, client, cli, config, diagnostics, local, relay, storage} = modules;
const runtimeCommandManifest = runtime.candidate
  ? JSON.parse(readFileSync(runtime.commandManifest, "utf8")) as CliCommandManifest
  : (modules as Awaited<ReturnType<typeof loadSourceModules>>).manifest.commandManifest;

const runtimeCreateFilesystemBoard = board.createFilesystemBoard;
const runtimeCreateRelayClient = client.createRelayClient;
const runtimeRunCli = cli.runCli;
const runtimeCreateCommonsPaths = config.createCommonsPaths;
const runtimeCreateIdentityProfileStore = config.createIdentityProfileStore;
const runtimeCreateRemoteConfigStore = config.createRemoteConfigStore;
const runtimeRenderDoctorReport = diagnostics.renderDoctorReport;
const runtimeCreateLocalCoordinator = local.createLocalCoordinator;
const runtimeCreateRelayServer = relay.createRelayServer;
const runtimeOpenLocalStore = storage.openLocalStore;
const runtimeOpenRemoteSubscriptionStore = storage.openRemoteSubscriptionStore;
const runtimeResolveSqliteBackupGeneration = storage.resolveSqliteBackupGeneration;

export const candidateRuntimeEnabled = runtime.candidate;
export const m7CreateFilesystemBoard = runtimeCreateFilesystemBoard;
export const m7CreateCommonsPaths = runtimeCreateCommonsPaths;
export const m7CreateIdentityProfileStore = runtimeCreateIdentityProfileStore;
export const m7CreateLocalCoordinator = runtimeCreateLocalCoordinator;
export const m7CreateRemoteConfigStore = runtimeCreateRemoteConfigStore;
export const m7CreateRelayServer = runtimeCreateRelayServer;
export const m7CommandManifest = runtimeCommandManifest;
export const m7CreateRelayClient = runtimeCreateRelayClient;
export const m7OpenLocalStore = runtimeOpenLocalStore;
export const m7OpenRemoteSubscriptionStore = runtimeOpenRemoteSubscriptionStore;
export const m7RenderDoctorReport = runtimeRenderDoctorReport;
export const m7ResolveSqliteBackupGeneration = runtimeResolveSqliteBackupGeneration;
export const m7RunCli = runtimeRunCli;
export const typescriptCli = runtime.typescriptCli;
