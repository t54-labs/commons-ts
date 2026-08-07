#!/usr/bin/env node

import {createCommonsPaths} from "../config/index.js";
import {daemonPort, runCommonsDaemonUntilSignal} from "../daemon/index.js";

try {
  await runCommonsDaemonUntilSignal({
    paths: createCommonsPaths(process.env),
    port: daemonPort(process.env),
    environment: process.env,
  });
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`commonsd failed: ${message}\n`);
  process.exitCode = 1;
}
