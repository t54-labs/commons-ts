import {RemoteClientError} from "../contracts/index.js";
import type {
  CreateRelayClientOptions,
  RelayClient,
} from "./relay-client-types.js";
import {createRelayCoordinationMethods} from "./relay-coordination-methods.js";
import {createRelayEventMethods} from "./relay-events.js";
import {createProjectBindingService} from "./relay-project-binding.js";
import {createRelayResourceMethods} from "./relay-resource-methods.js";
import {createRelayTransport} from "./relay-transport.js";

export type {
  CreateRelayClientOptions,
  RelayClient,
  RelayHttpMethod,
  RelayRequestOptions,
  RelayStatus,
  RemoteInboxOptions,
  RemoteInboxPage,
  RemoteInboxResult,
} from "./relay-client-types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1_048_576;
const DEFAULT_RETRY_DELAYS_MS = [100, 300] as const;
const DEFAULT_EVENT_STREAM_TIMEOUT_MS = 35_000;

function validateClientOptions(options: CreateRelayClientOptions): void {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const eventStreamTimeoutMs =
    options.eventStreamTimeoutMs ?? DEFAULT_EVENT_STREAM_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RemoteClientError("relay timeout must be a positive integer", {
      code: "relay_timeout_invalid",
    });
  }
  if (!Number.isSafeInteger(eventStreamTimeoutMs) || eventStreamTimeoutMs <= 0) {
    throw new RemoteClientError("relay event stream timeout must be a positive integer", {
      code: "relay_timeout_invalid",
    });
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new RemoteClientError("relay response limit must be a positive integer", {
      code: "relay_response_limit_invalid",
    });
  }
  if (retryDelaysMs.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new RemoteClientError("relay retry delays must be non-negative integers", {
      code: "relay_retry_delay_invalid",
    });
  }
}

export function createRelayClient(options: CreateRelayClientOptions): RelayClient {
  validateClientOptions(options);

  const transport = createRelayTransport(options);
  const projectBindings = createProjectBindingService({
    resolveProject: transport.resolveProject,
    loadStatus: (project) =>
      transport.request({method: "GET", path: "/v1/status", project}),
  });
  const resourceMethods = createRelayResourceMethods({
    remoteName: transport.remoteName,
    currentRemote: transport.currentRemote,
    resolveProject: transport.resolveProject,
    request: transport.request,
  });
  const coordinationMethods = createRelayCoordinationMethods({
    remoteName: transport.remoteName,
    resolveProject: transport.resolveProject,
    request: transport.request,
    projectBindings,
  });
  const eventMethods = createRelayEventMethods(transport, options);

  return {
    remoteName: transport.remoteName,
    resolveProject: transport.resolveProject,
    request: transport.request,
    ...resourceMethods,
    ...coordinationMethods,
    validateEventCursor: eventMethods.validateEventCursor,
    streamEvents: eventMethods.streamEvents,
    close: async () => {
      eventMethods.close();
      await transport.close();
    },
  };
}
