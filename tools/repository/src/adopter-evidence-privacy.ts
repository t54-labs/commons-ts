import {chmodSync, writeFileSync} from "node:fs";
import {basename} from "node:path";

const privateEvidencePatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/iu,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bnpm_[A-Za-z0-9]{20,}\b/u,
  /\bpypi-[A-Za-z0-9_-]{24,}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/u,
  /\bsk-(?:(?:proj|admin|svcacct)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{32,})\b/u,
  /\bCOMMONS_(?:RELAY|CONSOLE)_TOKEN\b/iu,
  /\b(?:authorization|proxy-authorization)\s*:\s*[^\s"',}][^"',}\r\n]*/iu,
  /\b(?:cookie|set-cookie)\s*:\s*[^\s"',}][^"',}\r\n]*/iu,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/iu,
  /https?:\/\/[^\s/:]+:[^\s/@]+@/iu,
  /["'](?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|cookies?|password|secret|session(?:[_-]?(?:id|token))?|set-cookie|token)["']\s*:/iu,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|cookies?|password|secret|session(?:[_-]?(?:id|token))?|set-cookie|token)\s*=\s*[^\s,;}]+/iu,
  /(?:\/Users\/[A-Za-z0-9._-]+(?:\/|\b)|\/home\/[A-Za-z0-9._-]+(?:\/|\b)|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\|\b))/u,
  /\/(?:private\/)?(?:tmp|var\/tmp)\/[^\s"'<>]+/iu,
  /\/(?:private\/)?var\/folders\/[^\s"'<>]+/iu,
] as const;

export function containsPrivateEvidence(value: string): boolean {
  return privateEvidencePatterns.some((pattern) => pattern.test(value));
}

export function assertPublicEvidence(value: unknown, label: string): void {
  if (containsPrivateEvidence(JSON.stringify(value))) {
    throw new Error(`${label} contains a private path or credential`);
  }
}

export function writeEvidenceJson(path: string, value: unknown): void {
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  if (containsPrivateEvidence(contents)) {
    throw new Error(`evidence contains a private path or secret marker: ${basename(path)}`);
  }
  writeFileSync(path, contents, {mode: 0o644});
  chmodSync(path, 0o644);
}

export function writeEvidenceText(path: string, contents: string): void {
  if (containsPrivateEvidence(contents)) {
    throw new Error(`evidence contains a private path or secret marker: ${basename(path)}`);
  }
  writeFileSync(path, contents, {mode: 0o644});
  chmodSync(path, 0o644);
}
