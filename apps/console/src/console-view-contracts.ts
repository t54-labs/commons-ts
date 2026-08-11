import type {PageMeta} from "./types";

export type AgentFilter = "active" | "all" | "online" | "idle" | "offline";
export type TaskFilter = "all" | "active" | "blocked";
export type ResourceFilter = "active" | "all";
export type WorkspaceFilter = "all" | "active_agents" | "active_tasks" | "blocked" | "broadcasts";

export interface PagedViewProps {
  page: PageMeta;
  pageNumber: number;
  canPrevious: boolean;
  onPrevious: () => void;
  onNext: () => void;
}
