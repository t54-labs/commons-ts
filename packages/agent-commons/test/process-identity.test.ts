import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {describe, expect, it} from "vitest";
import {inspectProcess} from "../src/process/process-identity.js";

describe("process identity inspection", () => {
  it("binds a live process to a stable start identity", () => {
    const first = inspectProcess(process.pid);
    const second = inspectProcess(process.pid);

    expect(first).toMatchObject({
      alive: true,
      token: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(second.token).toBe(first.token);
    expect(first.state).not.toMatch(/^[ZX]/u);
  });

  it.skipIf(process.platform !== "linux")(
    "includes the Linux boot id and start ticks in the token",
    () => {
      const stat = readFileSync(`/proc/${String(process.pid)}/stat`, "utf8").trim();
      const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/u);
      const startedTicks = fields[19];
      const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      expect(startedTicks).toBeTruthy();
      const expected = createHash("sha256")
        .update(`linux\0${String(process.pid)}\0${bootId}\0${String(startedTicks)}`)
        .digest("hex");

      const inspection = inspectProcess(process.pid);
      expect(inspection.token).toBe(expected);
      expect(inspection.started_at_ms).toBeNull();
    },
  );

  it("reports an impossible PID as exited", () => {
    expect(inspectProcess(2_147_483_647)).toEqual({
      alive: false,
      token: null,
      started_at_ms: null,
      state: null,
      command: null,
    });
  });
});
