import {describe, expect, it} from "vitest";
import {createPaymentIntent, summarize} from "../src/payment-api.ts";
import {runOnce} from "../src/worker.ts";

describe("TypeScript demo worker", () => {
  it("preserves the frozen Python payment intent behavior", () => {
    const intent = createPaymentIntent("demo-intent-001", 1_250);
    expect(intent).toEqual({
      intentId: "demo-intent-001",
      amountCents: 1_250,
      currency: "USD",
      status: "created",
    });
    expect(summarize(intent)).toBe("demo-intent-001:1250:USD:created");
    expect(runOnce()).toBe("demo-intent-001:1250:USD:created");
  });

  it("rejects invalid payment inputs", () => {
    expect(() => createPaymentIntent("demo", 0)).toThrow("positive safe integer");
    expect(() => createPaymentIntent("", 1)).toThrow("intentId");
    expect(() => createPaymentIntent("demo", 1, "usd")).toThrow("three-letter code");
  });
});
