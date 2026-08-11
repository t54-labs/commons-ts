import type {RemoteDefinition} from "../config/index.js";
import type {RelayHttpMethod} from "./relay-client-types.js";
import type {RelayProjectBindingService} from "./relay-project-binding.js";

export interface RelayMethodRequest {
  method: RelayHttpMethod;
  path: string;
  payload?: Record<string, unknown>;
  query?: Readonly<Record<string, unknown>>;
  requireAuth?: boolean;
  project?: string;
  retry?: boolean;
}

export interface RelayMethodContext {
  remoteName: string;
  currentRemote(): RemoteDefinition;
  resolveProject(project?: string): string;
  request(options: RelayMethodRequest): Promise<unknown>;
}

export interface RelayCoordinationContext
  extends Pick<RelayMethodContext, "remoteName" | "resolveProject" | "request"> {
  projectBindings: RelayProjectBindingService;
}
