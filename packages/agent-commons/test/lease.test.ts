import {describe, expect, it} from "vitest";
import type {RelayLeaseMode} from "../src/contracts/index.js";
import {
  isFencedLeaseMode,
  leaseModesConflict,
  relayLeaseMode,
  relayLeaseTtlSeconds,
} from "../src/core/index.js";

const modes: RelayLeaseMode[] = ["observe", "read", "write", "exclusive", "maintenance"];
const compatibleExistingModes: Readonly<Record<RelayLeaseMode, readonly RelayLeaseMode[]>> = {
  observe: ["observe", "read", "write"],
  read: ["observe", "read"],
  write: ["observe"],
  exclusive: [],
  maintenance: [],
};

describe("lease domain", () => {
  it("matches the asymmetric compatibility matrix for every mode pair", () => {
    for (const requested of modes) {
      for (const existing of modes) {
        expect(leaseModesConflict(existing, requested), `${existing} -> ${requested}`).toBe(
          !compatibleExistingModes[requested].includes(existing),
        );
      }
    }
  });

  it("identifies fenced modes and validates modes and TTL values", () => {
    expect(modes.filter(isFencedLeaseMode)).toEqual(["write", "exclusive", "maintenance"]);
    expect(relayLeaseMode(undefined)).toBe("write");
    expect(() => relayLeaseMode("shared")).toThrowError("invalid lease mode: shared");
    expect(relayLeaseTtlSeconds({})).toBe(1_800);
    expect(relayLeaseTtlSeconds({ttl: "2h"})).toBe(7_200);
    expect(relayLeaseTtlSeconds({ttl_seconds: "45"})).toBe(45);
    expect(() => relayLeaseTtlSeconds({ttl_seconds: 0})).toThrowError(
      expect.objectContaining({code: "invalid_lease_ttl"}),
    );
    expect(() => relayLeaseTtlSeconds({ttl_seconds: "1e3"})).toThrowError(
      expect.objectContaining({code: "invalid_lease_ttl"}),
    );
    expect(() => relayLeaseTtlSeconds({ttl: "soon"})).toThrowError(
      expect.objectContaining({code: "invalid_lease_ttl"}),
    );
    expect(() => relayLeaseTtlSeconds({ttl_seconds: -1})).toThrowError(
      expect.objectContaining({code: "invalid_lease_ttl"}),
    );
  });
});
