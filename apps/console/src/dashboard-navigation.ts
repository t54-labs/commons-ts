import type {RefObject} from "react";
import {logout} from "./api";
import type {AgentDetailsController} from "./useAgentDetails";
import type {DayActivityController} from "./useDayActivity";
import type {ProjectCollectionController} from "./useProjectCollection";
import type {WorkspaceDataController} from "./useWorkspaceData";
import type {AgentFilter, TaskFilter, WorkspaceFilter} from "./console-view-contracts";
import type {
  ActivityEvent,
  Agent,
  ConsoleView,
  Message,
  ProjectOverviewDetail,
  WorkspaceBroadcast,
} from "./types";

export type WorkspaceView = "overview" | "directory";

interface DashboardNavigationState {
  projectId: string;
  view: ConsoleView;
  activeDetail: ProjectOverviewDetail | null;
  selectedProjectId: RefObject<string>;
  workspaceView: RefObject<WorkspaceView>;
  setProjectId: (projectId: string) => void;
  setView: (view: ConsoleView) => void;
  setWorkspaceView: (view: WorkspaceView) => void;
  setWorkspaceFilter: (filter: WorkspaceFilter) => void;
  setQuery: (query: string) => void;
  setSelectedMessage: (message: Message | WorkspaceBroadcast | null) => void;
}

export interface DashboardNavigationContext {
  state: DashboardNavigationState;
  workspace: WorkspaceDataController;
  collection: ProjectCollectionController;
  agentDetails: AgentDetailsController;
  dayActivity: DayActivityController;
  onUnauthorized: () => void;
}

export interface DashboardNavigationController {
  openWorkspace: (filter?: WorkspaceFilter) => void;
  openDirectory: () => void;
  openProject: (projectId: string, view?: ConsoleView) => void;
  openProjectView: (view: ConsoleView) => void;
  openAgents: (filter: AgentFilter) => void;
  openTasks: (filter: TaskFilter) => void;
  openWorkspaceBroadcast: (message: WorkspaceBroadcast) => void;
  openVillageAgent: (projectId: string, agent: Agent) => void;
  handleActivity: (event: ActivityEvent) => void;
  signOut: () => Promise<void>;
  refreshVisibleData: () => void;
  retryVisibleData: () => void;
}

function openWorkspace(
  context: DashboardNavigationContext,
  filter: WorkspaceFilter = "all",
): void {
  const {state, workspace, collection, agentDetails, dayActivity} = context;
  workspace.invalidateDirectory();
  state.selectedProjectId.current = "";
  workspace.clearProject();
  collection.invalidate();
  state.setProjectId("");
  state.setView("overview");
  state.workspaceView.current = "overview";
  state.setWorkspaceView("overview");
  state.setWorkspaceFilter(filter);
  state.setQuery("");
  agentDetails.close();
  dayActivity.close();
  state.setSelectedMessage(null);
}

function openDirectory(context: DashboardNavigationContext): void {
  const {state, workspace, collection, agentDetails, dayActivity} = context;
  state.selectedProjectId.current = "";
  workspace.clearProject();
  collection.invalidate();
  state.setProjectId("");
  state.setView("overview");
  state.workspaceView.current = "directory";
  state.setWorkspaceView("directory");
  state.setWorkspaceFilter("all");
  state.setQuery("");
  agentDetails.close();
  dayActivity.close();
  state.setSelectedMessage(null);
  if (!workspace.directory) workspace.beginDirectoryLoading();
  void workspace.refreshDirectory();
}

function openProject(
  context: DashboardNavigationContext,
  projectId: string,
  view: ConsoleView = "overview",
): void {
  const {state, workspace, collection, agentDetails, dayActivity} = context;
  workspace.invalidateDirectory();
  state.selectedProjectId.current = projectId;
  state.workspaceView.current = "overview";
  state.setWorkspaceView("overview");
  workspace.prepareProject(projectId);
  collection.invalidate();
  state.setProjectId(projectId);
  state.setView(view);
  workspace.clearError();
  state.setQuery("");
  agentDetails.close();
  dayActivity.close();
  state.setSelectedMessage(null);
}

function openProjectView(context: DashboardNavigationContext, view: ConsoleView): void {
  context.collection.invalidate();
  context.state.setView(view);
  context.state.setQuery("");
}

function openAgents(context: DashboardNavigationContext, filter: AgentFilter): void {
  context.collection.changeAgentFilter(filter);
  openProjectView(context, "agents");
}

function openTasks(context: DashboardNavigationContext, filter: TaskFilter): void {
  context.collection.changeTaskFilter(filter);
  openProjectView(context, "tasks");
}

function openWorkspaceBroadcast(
  context: DashboardNavigationContext,
  message: WorkspaceBroadcast,
): void {
  const {state, workspace, collection, dayActivity} = context;
  workspace.invalidateDirectory();
  state.selectedProjectId.current = message.project_id;
  state.workspaceView.current = "overview";
  state.setWorkspaceView("overview");
  workspace.prepareProject(message.project_id);
  collection.invalidate();
  state.setProjectId(message.project_id);
  state.setView("broadcasts");
  state.setQuery("");
  dayActivity.close();
  state.setSelectedMessage(message);
}

function openVillageAgent(
  context: DashboardNavigationContext,
  projectId: string,
  agent: Agent,
): void {
  openProject(context, projectId);
  context.agentDetails.open(agent);
}

function handleActivity(context: DashboardNavigationContext, event: ActivityEvent): void {
  const {state, collection, agentDetails} = context;
  if (!state.activeDetail) return;
  if (event.event_type.startsWith("message")) {
    const messageId = String(event.payload.message_id || "");
    const message = [
      ...state.activeDetail.broadcasts,
      ...(collection.broadcastsPage?.broadcasts || []),
    ].find((item) => item.message_id === messageId);
    const recipient = String(event.payload.recipient_agent_id || "");
    if (recipient) {
      const knownAgents = [
        ...state.activeDetail.agents,
        ...(collection.agentsPage?.agents || []),
      ];
      const agent = knownAgents.find((item) =>
        item.agent_id === recipient || item.agent_id === event.actor_agent_id
      );
      openAgents(context, "all");
      agentDetails.openById(agent?.agent_id || event.actor_agent_id || recipient, knownAgents);
      return;
    }
    openProjectView(context, "broadcasts");
    if (message) state.setSelectedMessage(message);
    return;
  }
  if (event.event_type.startsWith("agent")) {
    openAgents(context, "all");
    const knownAgents = [
      ...state.activeDetail.agents,
      ...(collection.agentsPage?.agents || []),
    ];
    const agent = knownAgents.find((item) => item.agent_id === event.actor_agent_id);
    if (agent) agentDetails.open(agent);
    else if (event.actor_agent_id) agentDetails.openById(event.actor_agent_id, knownAgents);
    return;
  }
  if (event.event_type.startsWith("task")) {
    openTasks(context, "all");
    return;
  }
  if (event.event_type.startsWith("lease") || event.event_type.startsWith("deploy")) {
    openProjectView(context, "resources");
    return;
  }
  openProjectView(context, "overview");
}

async function signOut(context: DashboardNavigationContext): Promise<void> {
  try {
    await logout();
  } finally {
    context.onUnauthorized();
  }
}

function refreshVisibleData(context: DashboardNavigationContext): void {
  const {state, workspace, collection, dayActivity} = context;
  void workspace.refreshOverview();
  void workspace.refreshVillage();
  if (state.workspaceView.current === "directory" && !state.selectedProjectId.current) {
    void workspace.refreshDirectory();
  }
  dayActivity.refresh();
  if (state.projectId) {
    void workspace.refreshProject(state.projectId, !state.activeDetail);
  }
  if (state.projectId && state.view !== "overview") collection.refresh();
}

function retryVisibleData(context: DashboardNavigationContext): void {
  const {state, workspace, collection} = context;
  void workspace.refreshOverview();
  void workspace.refreshVillage();
  if (state.projectId) void workspace.refreshProject(state.projectId, true);
  if (state.projectId && state.view !== "overview") collection.refresh();
}

export function createDashboardNavigation(
  context: DashboardNavigationContext,
): DashboardNavigationController {
  return {
    openWorkspace: (filter = "all") => openWorkspace(context, filter),
    openDirectory: () => openDirectory(context),
    openProject: (projectId, view = "overview") => openProject(context, projectId, view),
    openProjectView: (view) => openProjectView(context, view),
    openAgents: (filter) => openAgents(context, filter),
    openTasks: (filter) => openTasks(context, filter),
    openWorkspaceBroadcast: (message) => openWorkspaceBroadcast(context, message),
    openVillageAgent: (projectId, agent) => openVillageAgent(context, projectId, agent),
    handleActivity: (event) => handleActivity(context, event),
    signOut: () => signOut(context),
    refreshVisibleData: () => refreshVisibleData(context),
    retryVisibleData: () => retryVisibleData(context),
  };
}
