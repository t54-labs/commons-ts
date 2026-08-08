export interface PaymentIntent {
  readonly intentId: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly status: "created";
}

export function createPaymentIntent(
  intentId: string,
  amountCents: number,
  currency = "USD",
): PaymentIntent {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new RangeError("amountCents must be a positive safe integer");
  }
  if (!intentId) throw new TypeError("intentId must not be empty");
  if (!/^[A-Z]{3}$/u.test(currency)) throw new TypeError("currency must be a three-letter code");
  return Object.freeze({intentId, amountCents, currency, status: "created"});
}

export function summarize(intent: PaymentIntent): string {
  return `${intent.intentId}:${intent.amountCents}:${intent.currency}:${intent.status}`;
}
