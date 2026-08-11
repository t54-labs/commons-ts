import {
  createRelayAgentMethods,
  type RelayAgentMethods,
} from "./relay-agent-methods.js";
import type {RelayMethodContext} from "./relay-method-context.js";
import {
  createRelayMessageMethods,
  type RelayMessageMethods,
} from "./relay-message-methods.js";
import {
  createRelayStatusMethods,
  type RelayStatusMethods,
} from "./relay-status-methods.js";

export interface RelayResourceMethods
  extends RelayStatusMethods,
    RelayAgentMethods,
    RelayMessageMethods {}

export function createRelayResourceMethods(
  context: RelayMethodContext,
): RelayResourceMethods {
  const agentMethods = createRelayAgentMethods(context);
  return {
    ...createRelayStatusMethods(context, agentMethods.listAgents),
    ...agentMethods,
    ...createRelayMessageMethods(context),
  };
}
