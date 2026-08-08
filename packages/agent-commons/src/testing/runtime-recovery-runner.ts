#!/usr/bin/env node
import {runRuntimeRecoveryProcessMatrix} from "./runtime-recovery-process.js";

const controller = new AbortController();
const interrupt = (): void => controller.abort(new Error("runtime recovery interrupted by SIGINT"));
const terminate = (): void => controller.abort(new Error("runtime recovery interrupted by SIGTERM"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", terminate);

try {
  const report = await runRuntimeRecoveryProcessMatrix({
    ...(process.env["COMMONS_TEST_CLI_ENTRYPOINT"]
      ? {cliEntrypoint: process.env["COMMONS_TEST_CLI_ENTRYPOINT"]}
      : {}),
    holdAfterSetup: process.env["COMMONS_TEST_HOLD_AFTER_SETUP"] === "1",
    holdRelayAfterSpawn: process.env["COMMONS_TEST_HOLD_RELAY_AFTER_SPAWN"] === "1",
    keepArtifacts: process.env["COMMONS_TEST_KEEP_ARTIFACTS"] === "1",
    ...(process.env["COMMONS_TEST_PLATFORM_LABEL"]
      ? {platformLabel: process.env["COMMONS_TEST_PLATFORM_LABEL"]}
      : {}),
    ...(process.env["COMMONS_TEST_READY_FILE"]
      ? {readyFile: process.env["COMMONS_TEST_READY_FILE"]}
      : {}),
    signal: controller.signal,
  });
  process.stdout.write(`${JSON.stringify(report)}\n`);
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
}
