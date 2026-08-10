import {spawn} from "node:child_process";
import {once} from "node:events";
import {describe, expect, it} from "vitest";
import {describeSoakProcessExit} from "../src/testing/soak-process-diagnostics.js";

describe("soak process diagnostics", () => {
  it("reports a nonzero exit code without inventing a signal", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(23)"]);
    await once(child, "exit");

    expect(describeSoakProcessExit(child)).toBe("exitCode=23 signalCode=null");
  });

  it.skipIf(process.platform === "win32")(
    "reports the terminating signal when no exit code exists",
    async () => {
      const child = spawn(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
      await once(child, "exit");

      expect(describeSoakProcessExit(child)).toBe("exitCode=null signalCode=SIGTERM");
    },
  );

  it("renders crash signals used by soak failure reports", () => {
    expect(describeSoakProcessExit({exitCode: null, signalCode: "SIGBUS"})).toBe(
      "exitCode=null signalCode=SIGBUS",
    );
  });
});
