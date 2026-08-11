import {useEffect, useRef, useState} from "react";
import {getSession} from "./api";
import {
  DashboardPresentation,
  type DashboardPresentationController,
} from "./DashboardPresentation";
import {LoadingScreen, LoginScreen} from "./ConsoleSessionViews";
import {PROJECT_NAV_ITEMS} from "./ProjectNavigation";
import type {WorkspaceFilter} from "./console-view-contracts";
import {
  createDashboardNavigation,
  type WorkspaceView,
} from "./dashboard-navigation";
import {useAgentDetails} from "./useAgentDetails";
import {useDayActivity} from "./useDayActivity";
import {useLiveConsoleRefresh} from "./useLiveConsoleRefresh";
import {useProjectCollection} from "./useProjectCollection";
import {useWorkspaceData} from "./useWorkspaceData";
import type {ConsoleView, Message, WorkspaceBroadcast} from "./types";

function Dashboard({onUnauthorized}: {onUnauthorized: () => void}) {
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>("overview");
  const [projectId, setProjectId] = useState("");
  const [view, setView] = useState<ConsoleView>("overview");
  const [workspaceFilter, setWorkspaceFilter] = useState<WorkspaceFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedMessage, setSelectedMessage] = useState<Message | WorkspaceBroadcast | null>(null);
  const selectedProjectId = useRef("");
  const workspaceViewRef = useRef<WorkspaceView>("overview");
  const workspace = useWorkspaceData({projectId, selectedProjectId, onUnauthorized});
  const dayActivity = useDayActivity({selectedProjectId, onUnauthorized});
  const collection = useProjectCollection({
    projectId,
    selectedProjectId,
    view,
    detailProjectId: workspace.detail?.project.project_id ?? null,
    query,
    handleError: workspace.handleError,
    clearError: workspace.clearError,
  });
  const agentDetails = useAgentDetails({
    selectedProjectId,
    handleError: workspace.handleError,
  });
  const {live} = useLiveConsoleRefresh({
    overview: workspace.overview,
    projectId,
    view,
    selectedProjectId,
    workspaceView: workspaceViewRef,
    refreshOverview: workspace.refreshOverview,
    refreshVillage: workspace.refreshVillage,
    refreshDirectory: workspace.refreshDirectory,
    refreshProject: workspace.refreshProject,
    refreshCollection: collection.refresh,
    refreshSelectedAgent: agentDetails.refresh,
    refreshSelectedAgentForActivity: agentDetails.refreshForActivity,
  });

  const activeDetail = workspace.detail?.project.project_id === projectId
    ? workspace.detail
    : null;
  const projectIsLoading = Boolean(
    projectId && workspace.projectLoadingId === projectId && !activeDetail,
  );
  const selectedProject = workspace.overview?.projects.find(
    (project) => project.project_id === projectId,
  ) || null;
  const currentTitle = PROJECT_NAV_ITEMS.find((item) => item.id === view)?.label || "Overview";
  const normalizedQuery = query.trim().toLowerCase();
  const navigation = createDashboardNavigation({
    state: {
      projectId,
      view,
      activeDetail,
      selectedProjectId,
      workspaceView: workspaceViewRef,
      setProjectId,
      setView,
      setWorkspaceView,
      setWorkspaceFilter,
      setQuery,
      setSelectedMessage,
    },
    workspace,
    collection,
    agentDetails,
    dayActivity,
    onUnauthorized,
  });
  const controller: DashboardPresentationController = {
    state: {
      workspaceView,
      projectId,
      view,
      workspaceFilter,
      query,
      normalizedQuery,
      currentTitle,
      selectedMessage,
      activeDetail,
      projectIsLoading,
      selectedProject,
    },
    data: {workspace, collection, agentDetails, dayActivity},
    actions: {
      ...navigation,
      setQuery,
      setWorkspaceFilter,
      setSelectedMessage,
    },
    live,
  };

  return <DashboardPresentation controller={controller} />;
}

export default function App() {
  const [auth, setAuth] = useState<"loading" | "authenticated" | "unauthenticated">("loading");

  useEffect(() => {
    getSession().then(() => setAuth("authenticated")).catch(() => setAuth("unauthenticated"));
  }, []);

  if (auth === "loading") return <LoadingScreen />;
  if (auth === "unauthenticated") return <LoginScreen onAuthenticated={() => setAuth("authenticated")} />;
  return <Dashboard onUnauthorized={() => setAuth("unauthenticated")} />;
}
