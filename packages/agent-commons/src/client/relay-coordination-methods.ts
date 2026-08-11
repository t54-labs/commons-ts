import type {RelayCoordinationContext} from "./relay-method-context.js";
import {
  createRelayLeaseMethods,
  type RelayLeaseMethods,
} from "./relay-lease-methods.js";
import {
  createRelayTaskMethods,
  type RelayTaskMethods,
} from "./relay-task-methods.js";

export interface RelayCoordinationMethods
  extends RelayLeaseMethods,
    RelayTaskMethods {}

export function createRelayCoordinationMethods(
  context: RelayCoordinationContext,
): RelayCoordinationMethods {
  return {
    ...createRelayLeaseMethods(context),
    ...createRelayTaskMethods(context),
  };
}
