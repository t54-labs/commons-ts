import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {lstatSync, readFileSync, realpathSync} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {defaultRepositoryRoot, repositoryPath} from "./repository.ts";

type JsonObject = Record<string, unknown>;

const linuxImage =
  "node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8";
const platformImages = {
  "linux/amd64": "node:24.14.0-bookworm-slim@sha256:4bd6219054c8bebcd26a66bfd8ca0bd6e1024b4b97474c59bb7ee3bbcbef4fe8",
  "linux/arm64": "node:24.14.0-bookworm-slim@sha256:b3e8b37cd3102ef30c77d039f15baffe72c18fa23058c6e18b75a2e2faaad2e3",
} as const;
const reportPrefix = "COMMONS_M12_LINUX_REPORT=";

export interface CleanRoomCandidate {
  directory: string;
  filename: string;
  package: string;
  path: string;
  sha256: string;
  version: string;
}

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function regularFile(path: string, label: string): string {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1) {
    throw new Error(`${label} must be a non-empty regular file`);
  }
  return realpathSync(absolute);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function readCleanRoomCandidate(directory: string): CleanRoomCandidate {
  const canonicalDirectory = realpathSync(resolve(directory));
  if (!lstatSync(canonicalDirectory).isDirectory()) {
    throw new Error("release candidate path must be a directory");
  }
  const checksum = readFileSync(join(canonicalDirectory, "SHA256SUMS"), "utf8");
  const checksumMatch = /^([0-9a-f]{64})  (agent-commons-[A-Za-z0-9_.-]+\.tgz)\n?$/u.exec(
    checksum,
  );
  if (!checksumMatch?.[1] || !checksumMatch[2]) {
    throw new Error("release candidate checksum manifest is invalid");
  }
  const filename = checksumMatch[2];
  if (basename(filename) !== filename) throw new Error("release candidate filename is unsafe");
  const path = regularFile(join(canonicalDirectory, filename), "release candidate tarball");
  const actual = sha256(path);
  if (actual !== checksumMatch[1]) throw new Error("release candidate checksum differs");
  const manifest = object(
    JSON.parse(readFileSync(join(canonicalDirectory, "RELEASE-CANDIDATE.json"), "utf8")) as unknown,
    "release candidate manifest",
  );
  const tarball = object(manifest["tarball"], "release candidate tarball identity");
  const packageMatch = /^agent-commons@(.+)$/u.exec(String(manifest["package"] ?? ""));
  if (
    manifest["schema_version"] !== 1
    || !packageMatch?.[1]
    || tarball["name"] !== filename
    || tarball["sha256"] !== actual
    || tarball["bytes"] !== lstatSync(path).size
  ) {
    throw new Error("release candidate identity differs from exact tarball");
  }
  return {
    directory: canonicalDirectory,
    filename,
    package: String(manifest["package"]),
    path,
    sha256: actual,
    version: packageMatch[1],
  };
}

export function linuxCleanRoomDockerArguments(
  candidate: CleanRoomCandidate,
  harness: string,
  platform?: "linux/amd64" | "linux/arm64",
): string[] {
  const selectedImage = platform ? platformImages[platform] : linuxImage;
  const script = `
set -eu
export HOME=/home/node
export COMMONS_HOME=/home/node/.commons
export npm_config_cache=/home/node/.npm
export npm_config_prefix=/home/node/.local
export npm_config_update_notifier=false
export PATH=/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin
npm_1119() {
  node /usr/local/lib/node_modules/npm/bin/npx-cli.js -y npm@11.19.0 "$@"
}
mkdir -p /home/node/evidence /home/node/neutral
npm_1119 --version > /home/node/evidence/npm.txt
npm_1119 install --global "/candidate/${candidate.filename}" --loglevel=error >/dev/null
commons version --json > /home/node/evidence/version.json
commons install-skill --target all --scope user --json > /home/node/evidence/skills.json
commons runtime install --target codex --scope user --json > /home/node/evidence/runtime-codex.json
commons runtime install --target claude-code --scope user --json > /home/node/evidence/runtime-claude.json
commons runtime install --target cline --scope user --json > /home/node/evidence/runtime-cline.json
cd /home/node/neutral
commons scope enroll --workspace "$PWD" --mode disabled --json > /home/node/evidence/scope.json
commons doctor --fix --project-dir "$PWD" --json > /home/node/evidence/doctor.json
test -f /home/node/.agents/skills/commons/SKILL.md
test -f /home/node/.claude/skills/commons/SKILL.md
test -f /home/node/.cline/skills/commons/SKILL.md
test -f /home/node/.cline/rules/commons-bootstrap.md
COMMONS_TEST_CLI_ENTRYPOINT=/home/node/.local/lib/node_modules/agent-commons/dist/cli/commons.js \
  node /harness/adopter-workflow-runner.mjs > /home/node/evidence/adopter.json
commons runtime uninstall --target codex --scope user --json > /home/node/evidence/uninstall-codex.json
commons runtime uninstall --target claude-code --scope user --json > /home/node/evidence/uninstall-claude.json
commons runtime uninstall --target cline --scope user --json > /home/node/evidence/uninstall-cline.json
npm_1119 uninstall --global agent-commons --loglevel=error >/dev/null
test ! -e /home/node/.local/bin/commons
EXPECTED_VERSION=${JSON.stringify(candidate.version)} \
EXPECTED_SHA256=${JSON.stringify(candidate.sha256)} \
IMAGE=${JSON.stringify(selectedImage)} \
node --input-type=module <<'NODE'
import {readFileSync} from "node:fs";
const read = (name) => JSON.parse(readFileSync("/home/node/evidence/" + name + ".json", "utf8"));
const version = read("version");
const skills = read("skills");
const doctor = read("doctor");
const adopter = read("adopter");
const runtimes = ["codex", "claude", "cline"].map((name) => read("runtime-" + name));
const uninstalled = ["codex", "claude", "cline"].map((name) => read("uninstall-" + name));
if (
  version.version !== process.env.EXPECTED_VERSION
  || skills.ok !== true
  || doctor.ok !== true
  || doctor.connectivity?.attempted !== false
  || adopter.ok !== true
  || adopter.scopes?.network_canary_connections !== 0
  || runtimes.some((entry) => entry.ok !== true || entry.configured !== true)
  || uninstalled.some((entry) => entry.ok !== true || entry.configured !== false)
) process.exit(1);
const report = {
  ok: true,
  platform: process.platform,
  architecture: process.arch,
  node: process.version,
  npm: readFileSync("/home/node/evidence/npm.txt", "utf8").trim(),
  package: "agent-commons@" + version.version,
  tarball_sha256: process.env.EXPECTED_SHA256,
  image: process.env.IMAGE,
  source_checkout_mounted: false,
  doctor_ok: true,
  skills: ["codex", "claude-code", "cline"],
  runtime_adapters: ["codex", "claude-code", "cline"],
  collaboration: adopter.remote,
  scopes: adopter.scopes,
  uninstall_ok: true,
};
process.stdout.write(${JSON.stringify(reportPrefix)} + JSON.stringify(report) + "\\n");
NODE
`;
  return [
    "run",
    "--rm",
    ...(platform ? ["--platform", platform] : []),
    "--user",
    "1000:1000",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=256m,uid=1000,gid=1000",
    "--tmpfs",
    "/home/node:rw,exec,nosuid,nodev,size=512m,uid=1000,gid=1000",
    "--mount",
    `type=bind,src=${candidate.directory},dst=/candidate,readonly`,
    "--mount",
    `type=bind,src=${harness},dst=/harness/adopter-workflow-runner.mjs,readonly`,
    selectedImage,
    "sh",
    "-euc",
    script,
  ];
}

function runLinuxCleanRoom(
  candidateDirectory: string,
  repositoryRoot: string,
  platform?: "linux/amd64" | "linux/arm64",
): JsonObject {
  const candidate = readCleanRoomCandidate(candidateDirectory);
  const harness = regularFile(
    repositoryPath(
      repositoryRoot,
      "packages/agent-commons/dist/testing/adopter-workflow-runner.js",
    ),
    "compiled clean-room harness",
  );
  const result = spawnSync(
    "docker",
    linuxCleanRoomDockerArguments(candidate, harness, platform),
    {
      cwd: dirname(candidate.directory),
      encoding: "utf8",
      env: process.env,
      killSignal: "SIGKILL",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 600_000,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Linux clean-room container failed (${String(result.status)})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  const line = result.stdout
    .split("\n")
    .find((candidateLine) => candidateLine.startsWith(reportPrefix));
  if (!line) throw new Error("Linux clean-room container omitted its report");
  const report = object(JSON.parse(line.slice(reportPrefix.length)) as unknown, "Linux report");
  if (report["ok"] !== true || report["source_checkout_mounted"] !== false) {
    throw new Error("Linux clean-room report is invalid");
  }
  return report;
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      "candidate-dir": {type: "string"},
      json: {type: "boolean", default: false},
      platform: {type: "string"},
      root: {type: "string"},
    },
    strict: true,
  });
  if (!values["candidate-dir"]) throw new Error("--candidate-dir is required");
  if (
    values.platform !== undefined
    && values.platform !== "linux/amd64"
    && values.platform !== "linux/arm64"
  ) throw new Error("--platform must be linux/amd64 or linux/arm64");
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const report = runLinuxCleanRoom(values["candidate-dir"], root, values.platform);
  process.stdout.write(
    values.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : `Linux clean-room acceptance passed for ${String(report["package"])}.\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
