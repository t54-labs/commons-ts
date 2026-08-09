import type {RelayEvent} from "../contracts/index.js";

export interface RelayEventCursorBinding {
  streamId: string | null;
  eventHash: string | null;
}

export interface RelayEventStreamDescriptor {
  streamId: string;
  latestEventId: number;
  latestEventHash: string | null;
}

export interface RelayEventStreamOptions {
  project?: string;
  afterEventId?: number;
  cursorBinding?: RelayEventCursorBinding;
  signal?: AbortSignal;
}

/**
 * One-way Relay event delivery. Durable cursors, reconciliation, and runtime
 * wake behavior remain above this transport boundary.
 */
export interface RelayEventTransport {
  readonly remoteName: string;
  resolveProject(project?: string): string;
  validateEventCursor?(
    options?: RelayEventStreamOptions,
  ): Promise<RelayEventStreamDescriptor | null>;
  streamEvents(options?: RelayEventStreamOptions): AsyncIterable<RelayEvent>;
}
