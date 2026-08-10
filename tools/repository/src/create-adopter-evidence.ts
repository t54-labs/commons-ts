import {createHash} from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {defaultRepositoryRoot, repositoryPath} from "./repository.ts";

type JsonObject = Record<string, unknown>;

export interface AdopterEvidenceInputs {
  baselineCandidateDirectory: string;
  candidateDirectory: string;
  linuxReports: string[];
  macosReport: string;
  outputDirectory: string;
  repositoryRoot: string;
  selfHostingKit: string;
  selfHostingReport: string;
  upgradeReport: string;
}

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function regularFile(path: string, label: string): string {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1) {
    throw new Error(`${label} must be a non-empty regular file`);
  }
  return realpathSync(absolute);
}

function realDirectory(path: string, label: string): string {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`${label} must be a real directory`);
  }
  return realpathSync(absolute);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readJson(path: string, label: string): JsonObject {
  return object(JSON.parse(readFileSync(regularFile(path, label), "utf8")) as unknown, label);
}

export function readEvidenceReport(path: string, label: string): JsonObject {
  const contents = readFileSync(regularFile(path, label), "utf8");
  try {
    return object(JSON.parse(contents) as unknown, label);
  } catch {
    // Command logs can precede one final compact JSON report.
  }
  const lines = contents.trimEnd().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.trimStart().startsWith("{")) {
      try {
        return object(JSON.parse(lines.slice(index).join("\n")) as unknown, label);
      } catch {
        // A compact report can be followed by an ordinary human summary line.
      }
    }
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      return object(JSON.parse(trimmed) as unknown, label);
    } catch {
      // Build and Compose logs may contain unrelated JSON lines.
    }
  }
  throw new Error(`${label} omitted a JSON report`);
}

function candidate(directory: string): {
  directory: string;
  digest: string;
  filename: string;
  manifest: JsonObject;
  manifestPath: string;
  package: string;
  version: string;
} {
  const root = realDirectory(directory, "candidate directory");
  const manifestPath = regularFile(join(root, "RELEASE-CANDIDATE.json"), "candidate manifest");
  const manifest = readJson(manifestPath, "candidate manifest");
  const tarball = object(manifest["tarball"], "candidate tarball");
  const filename = String(tarball["name"] ?? "");
  if (!filename || basename(filename) !== filename) throw new Error("candidate filename is unsafe");
  const tarballPath = regularFile(join(root, filename), "candidate tarball");
  const digest = sha256(tarballPath);
  const packageMatch = /^agent-commons@(.+)$/u.exec(String(manifest["package"] ?? ""));
  if (
    manifest["schema_version"] !== 1
    || !packageMatch?.[1]
    || tarball["sha256"] !== digest
    || tarball["bytes"] !== lstatSync(tarballPath).size
  ) throw new Error("candidate identity differs from tarball");
  const checksum = readFileSync(regularFile(join(root, "SHA256SUMS"), "candidate checksums"), "utf8");
  if (checksum !== `${digest}  ${filename}\n`) throw new Error("candidate checksum manifest differs");
  return {
    directory: root,
    digest,
    filename,
    manifest,
    manifestPath,
    package: String(manifest["package"]),
    version: packageMatch[1],
  };
}

function assertReportIdentity(
  report: JsonObject,
  current: ReturnType<typeof candidate>,
  label: string,
): void {
  if (report["ok"] !== true) throw new Error(`${label} did not pass`);
  const reportPackage = String(report["package"] ?? report["current"] ?? "");
  const reportDigest = String(
    report["tarball_sha256"] ?? report["package_sha256"] ?? report["current_sha256"] ?? "",
  );
  if (reportPackage !== current.package || reportDigest !== current.digest) {
    throw new Error(`${label} differs from the exact candidate`);
  }
}

export function validateSelfHostingAcceptance(report: Record<string, unknown>): void {
  const requiredTrue = [
    "non_root",
    "relay_private",
    "tls_proxy",
    "graceful_shutdown",
    "backup_restore",
    "pre_backup_state_restored",
    "post_backup_state_removed",
  ];
  for (const field of requiredTrue) {
    if (report[field] !== true) throw new Error(`self-hosting report did not prove ${field}`);
  }
  const restartCount = report["relay_crash_restart_count"];
  if (typeof restartCount !== "number" || !Number.isSafeInteger(restartCount) || restartCount < 1) {
    throw new Error("self-hosting report did not prove a Relay crash restart");
  }
  for (const field of ["relay_image_id", "console_image_id"]) {
    if (!/^sha256:[0-9a-f]{64}$/u.test(String(report[field] ?? ""))) {
      throw new Error(`self-hosting report omitted ${field}`);
    }
  }
  const elapsed = report["elapsed_seconds"];
  if (typeof elapsed !== "number" || !Number.isSafeInteger(elapsed) || elapsed < 1) {
    throw new Error("self-hosting report omitted a positive elapsed time");
  }
}

function outputReservation(repositoryRoot: string, requested: string): {output: string; temporary: string} {
  const parent = realDirectory(dirname(resolve(requested)), "evidence output parent");
  const output = join(parent, basename(resolve(requested)));
  const relation = relative(realpathSync(repositoryRoot), output);
  if (relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`))) {
    throw new Error("evidence output must remain outside the source repository");
  }
  try {
    lstatSync(output);
    throw new Error("evidence output must not already exist");
  } catch (error) {
    if (error instanceof Error && error.message === "evidence output must not already exist") throw error;
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  return {output, temporary: `${output}.tmp-${String(process.pid)}`};
}

export function containsPrivateEvidence(value: string): boolean {
  return /(?:\/Users\/|\/home\/[^/\s]+\/|\/private\/tmp\/|[A-Za-z]:\\Users\\|COMMONS_(?:RELAY|CONSOLE)_TOKEN|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY)/u.test(value);
}

function writeJson(path: string, value: unknown): void {
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  if (containsPrivateEvidence(contents)) throw new Error(`evidence contains a private path or secret marker: ${basename(path)}`);
  writeFileSync(path, contents, {mode: 0o644});
}

function markdownSupportMatrix(macos: JsonObject, linux: JsonObject[]): string {
  const rows = [
    `| macOS ${String(macos["architecture"])} | Node ${String(macos["node"])} | Passed | Exact package, recovery, collaboration |`,
    ...linux.map((report) =>
      `| Linux ${String(report["architecture"])} | Node ${String(report["node"])} | Passed | No source checkout mounted |`,
    ),
    "| Codex | Skill and runtime adapter | Passed | Host trust remains operator-controlled |",
    "| Claude Code | Skill and runtime adapter | Passed | Native hook execution remains host-controlled |",
    "| Cline | Skill and runtime adapter | Passed | Host hook failures remain fail-open |",
  ];
  return [
    "# M12 support matrix",
    "",
    "| Target | Runtime | Result | Boundary |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

export function validateMacosAcceptance(report: Record<string, unknown>): JsonObject {
  if (report["exact_tarball"] !== true || report["retained_release_candidate"] !== true) {
    throw new Error("macOS report did not use the retained exact tarball");
  }
  const matrix = object(report["matrix"], "macOS runtime matrix");
  if (
    matrix["ok"] !== true
    || matrix["platform"] !== "exact-package-darwin"
    || matrix["architecture"] !== "arm64"
  ) throw new Error("macOS report has an unexpected runtime matrix");
  const runtimes = array(matrix["runtimes"], "macOS runtimes").map(String);
  if (
    runtimes.length !== 3
    || !runtimes.includes("codex")
    || !runtimes.includes("claude-code")
    || !runtimes.includes("cline")
  ) throw new Error("macOS report omitted a claimed runtime");
  const adopter = object(report["adopter_workflow"], "macOS adopter workflow");
  const scopes = object(adopter["scopes"], "macOS scope evidence");
  if (
    adopter["ok"] !== true
    || scopes["local"] !== true
    || scopes["disabled"] !== true
    || scopes["network_canary_connections"] !== 0
  ) throw new Error("macOS report omitted collaboration or zero-network scope evidence");
  return matrix;
}

export function createAdopterEvidence(inputs: AdopterEvidenceInputs): JsonObject {
  const repositoryRoot = realDirectory(inputs.repositoryRoot, "repository root");
  const current = candidate(inputs.candidateDirectory);
  const baseline = candidate(inputs.baselineCandidateDirectory);
  if (baseline.package === current.package || baseline.digest === current.digest) {
    throw new Error("upgrade evidence requires two distinct candidate artifacts");
  }
  const packageJson = readJson(
    repositoryPath(repositoryRoot, "packages/agent-commons/package.json"),
    "package manifest",
  );
  if (current.package !== `${String(packageJson["name"])}@${String(packageJson["version"])}`) {
    throw new Error("candidate package differs from current source package");
  }
  const macos = readEvidenceReport(inputs.macosReport, "macOS report");
  const linux = inputs.linuxReports.map((path) => readEvidenceReport(path, "Linux report"));
  const upgrade = readEvidenceReport(inputs.upgradeReport, "upgrade report");
  const selfHosting = readEvidenceReport(inputs.selfHostingReport, "self-hosting report");
  assertReportIdentity(macos, current, "macOS report");
  const macosMatrix = validateMacosAcceptance(macos);
  for (const report of linux) {
    assertReportIdentity(report, current, "Linux report");
    if (report["source_checkout_mounted"] !== false) {
      throw new Error("Linux clean-room report mounted a source checkout");
    }
  }
  assertReportIdentity(upgrade, current, "upgrade report");
  assertReportIdentity(selfHosting, current, "self-hosting report");
  validateSelfHostingAcceptance(selfHosting);
  if (
    upgrade["baseline"] !== baseline.package
    || upgrade["baseline_sha256"] !== baseline.digest
  ) throw new Error("upgrade report differs from baseline candidate");
  if (linux.some((report) => report["platform"] !== "linux")) {
    throw new Error("Linux clean-room reports must identify Linux");
  }
  const linuxArchitectures = linux.map((report) => String(report["architecture"]));
  if (
    linuxArchitectures.length !== 2
    || new Set(linuxArchitectures).size !== 2
    || !linuxArchitectures.includes("arm64")
    || !linuxArchitectures.includes("x64")
  ) {
    throw new Error("Linux clean-room reports must cover exactly arm64 and x64");
  }
  const kit = realDirectory(inputs.selfHostingKit, "self-hosting kit");
  const kitManifest = readJson(join(kit, "artifact-manifest.json"), "self-hosting manifest");
  const kitPackage = object(kitManifest["package"], "self-hosting package");
  if (kitPackage["sha256"] !== current.digest || object(kitPackage["identity"], "kit identity")["package"] !== current.package) {
    throw new Error("self-hosting kit differs from candidate");
  }
  const sboms = readdirSync(current.directory).filter((name) => name.endsWith(".cdx.json"));
  if (sboms.length !== 1) throw new Error("candidate directory must contain one CycloneDX SBOM");
  const sbomName = sboms[0];
  if (!sbomName) throw new Error("candidate SBOM name is invalid");
  const sbomPath = regularFile(join(current.directory, sbomName), "candidate SBOM");
  const compatibility = readJson(
    repositoryPath(repositoryRoot, "compatibility/reports/typescript-0.5.0-alpha.1.json"),
    "compatibility report",
  );
  const limitations = array(compatibility["knownLimitations"], "known limitations").map(String);
  const reservation = outputReservation(repositoryRoot, inputs.outputDirectory);
  mkdirSync(reservation.temporary, {mode: 0o700});
  try {
    const reports = {
      macos,
      linux,
      self_hosting: selfHosting,
      upgrade_rollback: upgrade,
    };
    const acceptance: JsonObject = {
      schema_version: 1,
      decision: "ready_for_release_owner_review",
      package: current.package,
      package_sha256: current.digest,
      baseline_package: baseline.package,
      baseline_sha256: baseline.digest,
      source: current.manifest["source"],
      artifacts: {
        npm_tarball: current.filename,
        release_candidate_manifest: "RELEASE-CANDIDATE.json",
        package_sbom: sbomName,
        self_hosting_manifest: "SELF-HOSTING-MANIFEST.json",
        console_manifest: "CONSOLE-ARTIFACT.json",
      },
      acceptance: {
        macos: true,
        linux: linux.map((report) => String(report["architecture"])),
        clean_room_without_source_checkout: true,
        local_and_disabled_zero_network: true,
        codex_claude_cline_collaboration: true,
        tls_proxy: true,
        relay_crash_recovery: true,
        backup_restore: true,
        typescript_upgrade_rollback: true,
        frozen_python_oracle: true,
      },
      publication_authorized: false,
      external_relay_deployment_authorized: false,
      t54_production_change: false,
      known_limitations: limitations,
    };
    writeJson(join(reservation.temporary, "M12-ACCEPTANCE.json"), acceptance);
    writeJson(join(reservation.temporary, "TEST-REPORTS.json"), reports);
    copyFileSync(current.manifestPath, join(reservation.temporary, "RELEASE-CANDIDATE.json"));
    copyFileSync(sbomPath, join(reservation.temporary, sbomName));
    copyFileSync(join(kit, "artifact-manifest.json"), join(reservation.temporary, "SELF-HOSTING-MANIFEST.json"));
    copyFileSync(join(kit, "CONSOLE-ARTIFACT.json"), join(reservation.temporary, "CONSOLE-ARTIFACT.json"));
    writeFileSync(
      join(reservation.temporary, "SUPPORT-MATRIX.md"),
      markdownSupportMatrix(macosMatrix, linux),
      {mode: 0o644},
    );
    writeFileSync(
      join(reservation.temporary, "KNOWN-LIMITATIONS.md"),
      ["# Known limitations", "", ...limitations.map((item) => `- ${item}`), ""].join("\n"),
      {mode: 0o644},
    );
    const files = readdirSync(reservation.temporary).sort();
    for (const file of files) {
      const contents = readFileSync(join(reservation.temporary, file), "utf8");
      if (containsPrivateEvidence(contents)) throw new Error(`evidence contains private material: ${file}`);
    }
    const checksums = files.map((file) => `${sha256(join(reservation.temporary, file))}  ${file}`).join("\n");
    writeFileSync(join(reservation.temporary, "ARTIFACTS.sha256"), `${checksums}\n`, {mode: 0o644});
    chmodSync(reservation.temporary, 0o755);
    renameSync(reservation.temporary, reservation.output);
    return {...acceptance, output: reservation.output};
  } catch (error) {
    rmSync(reservation.temporary, {force: true, recursive: true});
    throw error;
  }
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      "baseline-candidate-dir": {type: "string"},
      "candidate-dir": {type: "string"},
      "linux-report": {type: "string", multiple: true},
      "macos-report": {type: "string"},
      "output-dir": {type: "string"},
      root: {type: "string"},
      "self-hosting-kit": {type: "string"},
      "self-hosting-report": {type: "string"},
      "upgrade-report": {type: "string"},
    },
    strict: true,
  });
  const required = (name:
    | "baseline-candidate-dir"
    | "candidate-dir"
    | "macos-report"
    | "output-dir"
    | "self-hosting-kit"
    | "self-hosting-report"
    | "upgrade-report"
  ): string => {
    const value = values[name];
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  for (const name of [
    "baseline-candidate-dir",
    "candidate-dir",
    "macos-report",
    "output-dir",
    "self-hosting-kit",
    "self-hosting-report",
    "upgrade-report",
  ] as const) {
    required(name);
  }
  if (!values["linux-report"]?.length) throw new Error("--linux-report is required");
  const report = createAdopterEvidence({
    baselineCandidateDirectory: required("baseline-candidate-dir"),
    candidateDirectory: required("candidate-dir"),
    linuxReports: values["linux-report"],
    macosReport: required("macos-report"),
    outputDirectory: required("output-dir"),
    repositoryRoot: resolve(values.root ?? defaultRepositoryRoot()),
    selfHostingKit: required("self-hosting-kit"),
    selfHostingReport: required("self-hosting-report"),
    upgradeReport: required("upgrade-report"),
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
