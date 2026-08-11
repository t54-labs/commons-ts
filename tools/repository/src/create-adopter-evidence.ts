import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import {basename, dirname, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {
  assertReportIdentity,
  candidate,
  readEvidenceReport,
  readJson,
  realDirectory,
  repositorySourceIdentity,
  sameSourceIdentity,
  regularFile,
  sha256File,
} from "./adopter-evidence-identity.ts";
import type {JsonObject} from "./adopter-evidence-json.ts";
import {
  assertPublicEvidence,
  containsPrivateEvidence,
  writeEvidenceJson,
  writeEvidenceText,
} from "./adopter-evidence-privacy.ts";
import {validateSelfHostingKit} from "./adopter-evidence-self-hosting.ts";
import {validateCandidateSbom} from "./adopter-evidence-sbom.ts";
import {
  hasProcessIsolatedRuntimeIdentity,
  type LinuxAcceptanceProjection,
  type MacosAcceptanceProjection,
  validateLinuxAcceptance,
  validateM7RunEvidence,
  validateMacosAcceptance,
  validateSelfHostingAcceptance,
  validateUpgradeRollbackAcceptance,
} from "./adopter-evidence-validation.ts";
import {validateRepositoryCompatibilityReport} from "./compatibility-report.ts";
import {defaultRepositoryRoot, repositoryPath} from "./repository.ts";

export {readEvidenceReport} from "./adopter-evidence-identity.ts";
export {containsPrivateEvidence} from "./adopter-evidence-privacy.ts";
export {
  validateLinuxAcceptance,
  validateM7RunEvidence,
  validateMacosAcceptance,
  validateSelfHostingAcceptance,
  validateUpgradeRollbackAcceptance,
} from "./adopter-evidence-validation.ts";

export interface AdopterEvidenceInputs {
  baselineCandidateDirectory: string;
  candidateDirectory: string;
  linuxReports: string[];
  m7Report: string;
  macosReport: string;
  outputDirectory: string;
  repositoryRoot: string;
  selfHostingKit: string;
  selfHostingReport: string;
  upgradeReport: string;
}

function outputReservation(
  repositoryRoot: string,
  requested: string,
): {output: string; temporary: string} {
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
    if (error instanceof Error && error.message === "evidence output must not already exist") {
      throw error;
    }
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  return {output, temporary: `${output}.tmp-${String(process.pid)}`};
}

function markdownSupportMatrix(
  macos: Pick<MacosAcceptanceProjection, "architecture" | "node">,
  linux: Array<Pick<LinuxAcceptanceProjection, "architecture" | "node">>,
): string {
  const rows = [
    `| macOS ${macos.architecture} | Node ${macos.node} | Passed | Exact package, recovery, process-isolated runtime identities |`,
    ...linux.map((report) =>
      `| Linux ${report.architecture} | Node ${report.node} | Passed | No source checkout mounted |`,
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

export function createAdopterEvidence(inputs: AdopterEvidenceInputs): JsonObject {
  const repositoryRoot = realDirectory(inputs.repositoryRoot, "repository root");
  const current = candidate(inputs.candidateDirectory);
  assertPublicEvidence(current.manifest, "candidate manifest");
  const checkoutSource = repositorySourceIdentity(repositoryRoot);
  if (!sameSourceIdentity(current.source, checkoutSource)) {
    throw new Error("candidate source identity differs from the current repository checkout");
  }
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
  const packageLock = readJson(repositoryPath(repositoryRoot, "package-lock.json"), "package-lock.json");

  const macos = readEvidenceReport(inputs.macosReport, "macOS report");
  const linux = inputs.linuxReports.map((path) => readEvidenceReport(path, "Linux report"));
  const m7 = readEvidenceReport(inputs.m7Report, "M7 run report");
  const upgrade = readEvidenceReport(inputs.upgradeReport, "upgrade report");
  const selfHosting = readEvidenceReport(inputs.selfHostingReport, "self-hosting report");
  for (const [label, report] of [
    ["macOS report", macos],
    ["M7 run report", m7],
    ["upgrade report", upgrade],
    ["self-hosting report", selfHosting],
  ] as const) {
    assertPublicEvidence(report, label);
  }

  assertReportIdentity(macos, current, "macOS report");
  const validatedMacos = validateMacosAcceptance(macos, current);
  const validatedLinux = linux.map((report) => validateLinuxAcceptance(report, current));
  const validatedUpgrade = validateUpgradeRollbackAcceptance(upgrade, current, baseline);
  assertReportIdentity(selfHosting, current, "self-hosting report");
  const kit = validateSelfHostingKit(inputs.selfHostingKit, current);
  const validatedSelfHosting = validateSelfHostingAcceptance(
    selfHosting,
    kit.manifestSha256,
  );
  if (selfHosting["source_commit"] !== current.source.commit) {
    throw new Error("self-hosting report source differs from candidate");
  }
  const linuxArchitectures = validatedLinux.map((report) => report.architecture);
  if (
    linuxArchitectures.length !== 2
    || new Set(linuxArchitectures).size !== 2
    || !linuxArchitectures.includes("arm64")
    || !linuxArchitectures.includes("x64")
  ) {
    throw new Error("Linux clean-room reports must cover exactly arm64 and x64");
  }

  const compatibilityValidation = validateRepositoryCompatibilityReport(repositoryRoot);
  const compatibility = compatibilityValidation.projection;
  if (!compatibility) {
    throw new Error(
      `compatibility report is invalid: ${compatibilityValidation.failures.join("; ")}`,
    );
  }
  const validatedM7 = validateM7RunEvidence(m7, current, compatibility);
  const sboms = readdirSync(current.directory).filter((name) => name.endsWith(".cdx.json"));
  if (sboms.length !== 1) throw new Error("candidate directory must contain one CycloneDX SBOM");
  const sbomName = sboms[0];
  if (!sbomName) throw new Error("candidate SBOM name is invalid");
  const sbomPath = regularFile(join(current.directory, sbomName), "candidate SBOM");
  const sbom = readJson(sbomPath, "candidate SBOM");
  assertPublicEvidence(sbom, "candidate SBOM");
  validateCandidateSbom(sbom, current, packageLock, packageJson);

  const reservation = outputReservation(repositoryRoot, inputs.outputDirectory);
  mkdirSync(reservation.temporary, {mode: 0o700});
  try {
    const reports = {
      macos,
      linux: validatedLinux,
      frozen_python_compatibility: validatedM7,
      self_hosting: selfHosting,
      upgrade_rollback: validatedUpgrade,
    };
    const platformReports = [validatedMacos, ...validatedLinux];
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
        macos: validatedMacos.ok
          && validatedM7.toolchain.platform === "darwin"
          && validatedM7.toolchain.architecture === "arm64",
        linux: validatedLinux.map((report) => report.architecture),
        clean_room_without_source_checkout: validatedLinux.every(
          (report) => report.source_checkout_mounted === false,
        ),
        local_and_disabled_zero_network: platformReports.every(
          (report) => report.scopes.local
            && report.scopes.disabled
            && report.scopes.local_agents === 1
            && report.scopes.network_canary_connections === 0,
        ),
        process_isolated_codex_claude_cline_runtime_identity:
          hasProcessIsolatedRuntimeIdentity(platformReports),
        authenticated_codex_native_host: validatedMacos.authenticated_codex_native_host,
        tls_proxy: validatedSelfHosting.tls_proxy,
        relay_crash_recovery: validatedSelfHosting.relay_crash_restart_count > 0,
        backup_restore: validatedSelfHosting.backup_restore
          && validatedSelfHosting.pre_backup_state_restored
          && validatedSelfHosting.post_backup_state_removed,
        typescript_upgrade_rollback: validatedUpgrade.ok
          && validatedUpgrade.sqlite_integrity === "ok"
          && validatedUpgrade.audit_integrity === "ok",
        frozen_python_oracle: validatedM7.ok
          && validatedM7.gates.every((gate) => gate.passed),
      },
      publication_authorized: false,
      external_relay_deployment_authorized: false,
      t54_production_change: false,
      known_limitations: compatibility.knownLimitations,
    };
    writeEvidenceJson(join(reservation.temporary, "M12-ACCEPTANCE.json"), acceptance);
    writeEvidenceJson(join(reservation.temporary, "TEST-REPORTS.json"), reports);
    writeEvidenceJson(join(reservation.temporary, "RELEASE-CANDIDATE.json"), current.manifest);
    writeEvidenceJson(join(reservation.temporary, sbomName), sbom);
    writeEvidenceJson(join(reservation.temporary, "SELF-HOSTING-MANIFEST.json"), kit.manifest);
    writeEvidenceJson(join(reservation.temporary, "CONSOLE-ARTIFACT.json"), kit.consoleManifest);
    writeEvidenceText(
      join(reservation.temporary, "SUPPORT-MATRIX.md"),
      markdownSupportMatrix(validatedMacos, validatedLinux),
    );
    writeEvidenceText(
      join(reservation.temporary, "KNOWN-LIMITATIONS.md"),
      [
        "# Known limitations",
        "",
        ...compatibility.knownLimitations.map((item) => `- ${item}`),
        "",
      ].join("\n"),
    );
    const files = readdirSync(reservation.temporary).sort();
    for (const file of files) {
      const contents = readFileSync(join(reservation.temporary, file), "utf8");
      if (containsPrivateEvidence(contents)) {
        throw new Error(`evidence contains private material: ${file}`);
      }
    }
    const checksums = files
      .map((file) => `${sha256File(join(reservation.temporary, file))}  ${file}`)
      .join("\n");
    writeEvidenceText(join(reservation.temporary, "ARTIFACTS.sha256"), `${checksums}\n`);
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
      "m7-report": {type: "string"},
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
    | "m7-report"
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
    "m7-report",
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
    m7Report: required("m7-report"),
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
