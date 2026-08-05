import {prettyJson} from "../core/index.js";

export function serializeJson(value: unknown): string {
  return `${prettyJson(value)}\n`;
}

export function humanize(value: unknown): string {
  if (typeof value === "string") return `${value}\n`;
  if (value !== null && typeof value === "object" && "ok" in value && value.ok === true) {
    return "ok\n";
  }
  return serializeJson(value);
}
