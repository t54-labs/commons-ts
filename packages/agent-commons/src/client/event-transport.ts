import type {RelayEvent} from "../contracts/index.js";

export interface RelayEventStreamOptions {
  project?: string;
  afterEventId?: number;
  signal?: AbortSignal;
}

/**
 * One-way Relay event delivery. Durable cursors, reconciliation, and runtime
 * wake behavior remain above this transport boundary.
 */
export interface RelayEventTransport {
  readonly remoteName: string;
  resolveProject(project?: string): string;
  streamEvents(options?: RelayEventStreamOptions): AsyncIterable<RelayEvent>;
}
