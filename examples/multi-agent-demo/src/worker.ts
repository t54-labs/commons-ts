import {pathToFileURL} from "node:url";
import {createPaymentIntent, summarize} from "./payment-api.ts";

export function runOnce(): string {
  return summarize(createPaymentIntent("demo-intent-001", 1_250));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${runOnce()}\n`);
}
