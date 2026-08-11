import {
  AlertTriangle,
  Boxes,
  Gauge,
  KeyRound,
  LayoutDashboard,
  LogOut,
  MessageSquareText,
  RefreshCw,
  Search,
  Users,
} from "lucide-react";
import type {ReactNode} from "react";
import {
  ActivityRail,
  DaySummaryRail,
  ProjectActivityPlaceholder,
  WorkspaceBroadcastRail,
} from "./ActivityRails";
import {MetricButton} from "./ConsoleCards";
import {BrandMark} from "./ConsoleSessionViews";
import {AgentDrawer, MessageDrawer} from "./DetailDrawers";
import {DirectoryView} from "./DirectoryView";
import {ProjectStrip, ProjectTabs} from "./ProjectNavigation";
import {
  AgentsView,
  BroadcastsView,
  ProjectOverviewView,
  ResourcesView,
  TasksView,
} from "./ProjectViews";
import {WorkspaceOverview, scrollToProjects} from "./WorkspaceViews";
import type {WorkspaceFilter} from "./console-view-contracts";
import type {
  DashboardNavigationController,
  WorkspaceView,
} from "./dashboard-navigation";
import type {AgentDetailsController} from "./useAgentDetails";
import type {DayActivityController} from "./useDayActivity";
import type {ProjectCollectionController} from "./useProjectCollection";
import type {WorkspaceDataController} from "./useWorkspaceData";
import type {
  ConsoleView,
  Message,
  ProjectOverviewDetail,
  ProjectSummary,
  WorkspaceBroadcast,
} from "./types";

interface DashboardPresentationState {
  workspaceView: WorkspaceView;
  projectId: string;
  view: ConsoleView;
  workspaceFilter: WorkspaceFilter;
  query: string;
  normalizedQuery: string;
  currentTitle: string;
  selectedMessage: Message | WorkspaceBroadcast | null;
  activeDetail: ProjectOverviewDetail | null;
  projectIsLoading: boolean;
  selectedProject: ProjectSummary | null;
}

interface DashboardDataControllers {
  workspace: WorkspaceDataController;
  collection: ProjectCollectionController;
  agentDetails: AgentDetailsController;
  dayActivity: DayActivityController;
}

interface DashboardPresentationActions extends DashboardNavigationController {
  setQuery: (query: string) => void;
  setWorkspaceFilter: (filter: WorkspaceFilter) => void;
  setSelectedMessage: (message: Message | WorkspaceBroadcast | null) => void;
}

export interface DashboardPresentationController {
  state: DashboardPresentationState;
  data: DashboardDataControllers;
  actions: DashboardPresentationActions;
  live: boolean;
}

function projectContent(controller: DashboardPresentationController): ReactNode {
  const {state, data, actions} = controller;
  const {collection, agentDetails} = data;
  if (!state.activeDetail) return null;
  if (state.view === "overview") {
    return (
      <ProjectOverviewView
        detail={state.activeDetail}
        onAgent={agentDetails.open}
        onNavigate={actions.openProjectView}
        onBroadcast={actions.setSelectedMessage}
      />
    );
  }
  if (collection.loading) {
    return (
      <div
        className="content-skeleton content-skeleton--compact"
        aria-label={`Loading ${state.view}`}
        aria-busy="true"
      >
        <span /><span /><span />
      </div>
    );
  }
  if (!collection.paging) return null;
  if (state.view === "agents" && collection.agentsPage) {
    return (
      <AgentsView
        agents={collection.agentsPage.agents}
        filter={collection.agentFilter}
        onFilter={collection.changeAgentFilter}
        onAgent={agentDetails.open}
        {...collection.paging}
      />
    );
  }
  if (state.view === "tasks" && collection.tasksPage) {
    return (
      <TasksView
        tasks={collection.tasksPage.tasks}
        filter={collection.taskFilter}
        onFilter={collection.changeTaskFilter}
        {...collection.paging}
      />
    );
  }
  if (state.view === "broadcasts" && collection.broadcastsPage) {
    return (
      <BroadcastsView
        broadcasts={collection.broadcastsPage.broadcasts}
        onMessage={actions.setSelectedMessage}
        {...collection.paging}
      />
    );
  }
  if (state.view === "resources" && collection.leasesPage) {
    return (
      <ResourcesView
        leases={collection.leasesPage.leases}
        filter={collection.resourceFilter}
        onFilter={collection.changeResourceFilter}
        {...collection.paging}
      />
    );
  }
  return null;
}

function projectHeading(controller: DashboardPresentationController): ReactNode {
  const {state} = controller;
  if (!state.projectId) return null;
  const projectName = state.selectedProject?.display_name
    || state.activeDetail?.project.display_name
    || "Project";
  return (
    <header className="page-heading">
      <div>
        {state.view !== "overview" && <p>{projectName}</p>}
        <h1>{state.view === "overview" ? projectName : state.currentTitle}</h1>
      </div>
    </header>
  );
}

function projectSummary(controller: DashboardPresentationController): ReactNode {
  const {state, actions} = controller;
  if (state.projectId && state.activeDetail) {
    return (
      <div className="metrics-row metrics-row--project" aria-label="Project summary">
        <MetricButton icon={Gauge} label="Active tasks" value={state.activeDetail.project.active_task_count} detail="Current work" tone="yellow" onClick={() => actions.openTasks("active")} />
        <MetricButton icon={AlertTriangle} label="Blocked" value={state.activeDetail.project.blocked_task_count} detail="Needs coordination" tone="coral" onClick={() => actions.openTasks("blocked")} />
        <MetricButton icon={MessageSquareText} label="Broadcasts" value={state.activeDetail.project.broadcast_count} detail="Project-wide" tone="blue" onClick={() => actions.openProjectView("broadcasts")} />
        <MetricButton icon={KeyRound} label="Active leases" value={state.activeDetail.project.active_lease_count} detail="Shared resources" tone="plain" onClick={() => actions.openProjectView("resources")} />
      </div>
    );
  }
  if (!state.projectIsLoading) return null;
  return (
    <div
      className="metrics-skeleton metrics-skeleton--project"
      aria-label="Loading project summary"
      aria-busy="true"
    >
      <span /><span /><span /><span />
    </div>
  );
}

function workspaceContent(controller: DashboardPresentationController): ReactNode {
  const {state, data, actions} = controller;
  const {workspace} = data;
  if (workspace.overviewLoading && !workspace.overview) {
    return <div className="content-skeleton"><span /><span /><span /></div>;
  }
  if (!workspace.overview) return null;
  if (!state.projectId) {
    if (state.workspaceView === "directory") {
      return (
        <DirectoryView
          directory={workspace.directory}
          loading={workspace.directoryLoading}
          error={workspace.directoryError}
          query={state.normalizedQuery}
          onRetry={() => {
            workspace.beginDirectoryLoading();
            void workspace.refreshDirectory();
          }}
          onProject={actions.openProject}
          onAgent={actions.openVillageAgent}
        />
      );
    }
    return (
      <WorkspaceOverview
        overview={workspace.overview}
        village={workspace.village}
        villageLoading={workspace.villageLoading}
        villageError={workspace.villageError}
        filter={state.workspaceFilter}
        query={state.normalizedQuery}
        onFilter={actions.setWorkspaceFilter}
        onProject={actions.openProject}
        onAgent={actions.openVillageAgent}
        onBroadcast={actions.openWorkspaceBroadcast}
      />
    );
  }
  if (state.projectIsLoading) {
    return (
      <div className="content-skeleton" aria-label="Loading project details" aria-busy="true">
        <span /><span /><span />
      </div>
    );
  }
  return projectContent(controller);
}

function activitySidebar(controller: DashboardPresentationController): ReactNode {
  const {state, data, actions, live} = controller;
  const {workspace, dayActivity} = data;
  if (dayActivity.selectedDay) {
    return (
      <DaySummaryRail
        date={dayActivity.selectedDay}
        detail={dayActivity.detail}
        loading={dayActivity.loading}
        error={dayActivity.error}
        live={live}
        calendar={state.projectId
          ? state.activeDetail?.activity_calendar
          : workspace.overview?.activity_calendar}
        showProject={!state.projectId}
        onSelectDay={dayActivity.toggle}
        onClose={dayActivity.close}
        onLoadMore={dayActivity.loadMore}
        onEvent={(event) => {
          if (state.projectId) actions.handleActivity(event);
          else if (event.project_id) actions.openProject(event.project_id);
        }}
      />
    );
  }
  if (!state.projectId) {
    return (
      <WorkspaceBroadcastRail
        broadcasts={workspace.overview?.recent_broadcasts || []}
        live={live}
        calendar={workspace.overview?.activity_calendar}
        selectedDay={dayActivity.selectedDay}
        onSelectDay={dayActivity.toggle}
        onBroadcast={actions.openWorkspaceBroadcast}
      />
    );
  }
  if (!state.activeDetail) {
    return <ProjectActivityPlaceholder live={live} loading={state.projectIsLoading} />;
  }
  return (
    <ActivityRail
      events={state.activeDetail.activity}
      live={live}
      calendar={state.activeDetail.activity_calendar}
      selectedDay={dayActivity.selectedDay}
      onSelectDay={dayActivity.toggle}
      onEvent={actions.handleActivity}
    />
  );
}

function searchPrompt(state: DashboardPresentationState): string {
  if (state.projectId) return `Search ${state.currentTitle.toLowerCase()}`;
  return state.workspaceView === "directory" ? "Search directory" : "Search projects";
}

function projectNameForMessage(state: DashboardPresentationState): string {
  if (state.selectedMessage && "project_display_name" in state.selectedMessage) {
    return state.selectedMessage.project_display_name;
  }
  return state.selectedProject?.display_name
    || state.activeDetail?.project.display_name
    || "Project";
}

export function DashboardPresentation({
  controller,
}: {
  controller: DashboardPresentationController;
}) {
  const {state, data, actions} = controller;
  const prompt = searchPrompt(state);
  return (
    <main className="console-page">
      <section className="console-shell">
        <nav className="side-nav" aria-label="Console navigation">
          <BrandMark compact />
          <div className="side-nav__items">
            <button className={`nav-button ${!state.projectId && state.workspaceView === "overview" && state.workspaceFilter === "all" ? "nav-button--active" : ""}`} type="button" onClick={() => actions.openWorkspace("all")} title="Workspace overview" aria-label="Workspace overview"><LayoutDashboard size={19} /></button>
            <button className={`nav-button ${!state.projectId && state.workspaceView === "overview" && state.workspaceFilter !== "all" ? "nav-button--active" : ""}`} type="button" onClick={() => { actions.openWorkspace("all"); scrollToProjects(); }} title="Projects" aria-label="Projects"><Boxes size={19} /></button>
            <button className={`nav-button ${!state.projectId && state.workspaceView === "directory" ? "nav-button--active" : ""}`} type="button" onClick={actions.openDirectory} title="Directory" aria-label="Directory"><Users size={19} /></button>
          </div>
          <button className="nav-button nav-button--logout" type="button" onClick={actions.signOut} title="Sign out" aria-label="Sign out"><LogOut size={18} /></button>
        </nav>

        <div className="workspace-pane">
          <header className="workspace-topbar">
            <ProjectStrip projects={data.workspace.overview?.projects || []} projectId={state.projectId} onWorkspace={() => actions.openWorkspace("all")} onProject={actions.openProject} />
            <div className="search-field">
              <Search size={16} aria-hidden="true" />
              <input value={state.query} onChange={(event) => actions.setQuery(event.target.value)} placeholder={prompt} aria-label={prompt} />
            </div>
            <button className="icon-button" type="button" onClick={actions.refreshVisibleData} title="Refresh data" aria-label="Refresh data"><RefreshCw size={17} /></button>
          </header>

          <div className="workspace-content">
            {projectHeading(controller)}

            {state.projectId && <ProjectTabs view={state.view} onView={actions.openProjectView} />}

            {projectSummary(controller)}

            {data.workspace.error && <div className="error-banner"><AlertTriangle size={17} /><span>{data.workspace.error}</span><button type="button" onClick={actions.retryVisibleData}>Retry</button></div>}
            {workspaceContent(controller)}
          </div>
        </div>

        {activitySidebar(controller)}
      </section>
      {data.agentDetails.selectedAgent && state.activeDetail && <AgentDrawer agent={data.agentDetails.selectedAgent} detail={data.agentDetails.detail} loading={data.agentDetails.loading} onClose={data.agentDetails.close} onMessage={actions.setSelectedMessage} onLoadMore={data.agentDetails.loadMore} />}
      {state.selectedMessage && <MessageDrawer message={state.selectedMessage} projectName={projectNameForMessage(state)} onClose={() => actions.setSelectedMessage(null)} />}
    </main>
  );
}
