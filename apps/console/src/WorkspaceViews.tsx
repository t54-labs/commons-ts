import {
  AlertTriangle,
  Boxes,
  Gauge,
  Inbox,
  MessageSquareText,
  Users,
} from "lucide-react";
import {lazy, Suspense, useMemo} from "react";
import {
  BroadcastPreview,
  EmptyState,
  MetricButton,
  ProjectCard,
} from "./ConsoleCards";
import type {WorkspaceFilter} from "./console-view-contracts";
import type {Agent, Overview, VillageSnapshot, WorkspaceBroadcast} from "./types";

const AgentVillage = lazy(() => import("./AgentVillage"));

export function scrollToProjects() {
  window.requestAnimationFrame(() => {
    document.getElementById("workspace-projects")?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  });
}

export function WorkspaceOverview({
  overview,
  village,
  villageLoading,
  villageError,
  filter,
  query,
  onFilter,
  onProject,
  onAgent,
  onBroadcast,
}: {
  overview: Overview;
  village: VillageSnapshot | null;
  villageLoading: boolean;
  villageError: string;
  filter: WorkspaceFilter;
  query: string;
  onFilter: (filter: WorkspaceFilter) => void;
  onProject: (projectId: string) => void;
  onAgent: (projectId: string, agent: Agent) => void;
  onBroadcast: (message: WorkspaceBroadcast) => void;
}) {
  const projects = useMemo(() => {
    const next = overview.projects.filter((project) =>
      `${project.display_name} ${project.project_id} ${project.description || ""}`
        .toLowerCase()
        .includes(query),
    );
    if (filter === "active_agents") {
      return next
        .filter((project) => project.active_agent_count > 0)
        .sort((left, right) => right.active_agent_count - left.active_agent_count);
    }
    if (filter === "active_tasks") {
      return next
        .filter((project) => project.active_task_count > 0)
        .sort((left, right) => right.active_task_count - left.active_task_count);
    }
    if (filter === "blocked") {
      return next
        .filter((project) => project.blocked_task_count > 0)
        .sort((left, right) => right.blocked_task_count - left.blocked_task_count);
    }
    if (filter === "broadcasts") {
      return next
        .filter((project) => project.broadcast_count > 0)
        .sort((left, right) => right.broadcast_count - left.broadcast_count);
    }
    return next;
  }, [filter, overview.projects, query]);

  function selectFilter(next: WorkspaceFilter) {
    onFilter(next);
    scrollToProjects();
  }

  return (
    <div className="view-stack workspace-overview">
      <Suspense fallback={<section className="agent-village agent-village--module-loading"><div className="agent-village__stage"><div className="agent-village__loading"><span /><span>Opening the floor...</span></div></div></section>}>
        <AgentVillage
          snapshot={village}
          fallbackProjects={overview.projects}
          loading={villageLoading}
          error={villageError}
          onProject={onProject}
          onAgent={onAgent}
        />
      </Suspense>

      <div className="metrics-row metrics-row--five" aria-label="Workspace summary">
        <MetricButton icon={Boxes} label="Projects" value={overview.totals.projects} detail="All Relay projects" tone="plain" onClick={() => selectFilter("all")} pressed={filter === "all"} />
        <MetricButton icon={Users} label="Active / registered" value={`${overview.totals.active_agents} / ${overview.totals.registered_agents}`} detail="Current / known Agents" tone="teal" onClick={() => selectFilter("active_agents")} pressed={filter === "active_agents"} />
        <MetricButton icon={Gauge} label="Active tasks" value={overview.totals.active_tasks} detail="Across workspace" tone="yellow" onClick={() => selectFilter("active_tasks")} pressed={filter === "active_tasks"} />
        <MetricButton icon={AlertTriangle} label="Blocked" value={overview.totals.blocked_tasks} detail="Needs coordination" tone="coral" onClick={() => selectFilter("blocked")} pressed={filter === "blocked"} />
        <MetricButton icon={MessageSquareText} label="Broadcasts" value={overview.totals.broadcasts} detail="Project-wide messages" tone="blue" onClick={() => selectFilter("broadcasts")} pressed={filter === "broadcasts"} />
      </div>

      <section className="content-section" id="workspace-projects" aria-labelledby="workspace-projects-title">
        <div className="section-heading">
          <div><h2 id="workspace-projects-title">Projects</h2><p>Every private coordination scope in this Relay workspace.</p></div>
          <span>{projects.length} shown</span>
        </div>
        {projects.length ? (
          <div className="project-grid">
            {projects.map((project) => (
              <ProjectCard
                project={project}
                onClick={() => onProject(project.project_id)}
                key={project.project_id}
              />
            ))}
          </div>
        ) : <EmptyState icon={Boxes} title="No projects in this view" body="Choose another summary metric to change the project filter." />}
      </section>

      <section className="content-section workspace-broadcasts" aria-labelledby="workspace-broadcasts-title">
        <div className="section-heading">
          <div><h2 id="workspace-broadcasts-title">Recent broadcasts</h2><p>Project-wide messages, separated from direct agent conversations.</p></div>
          <span>{overview.recent_broadcasts.length} recent</span>
        </div>
        {overview.recent_broadcasts.length ? (
          <div className="broadcast-preview-grid">
            {overview.recent_broadcasts.slice(0, 4).map((message) => (
              <BroadcastPreview
                key={message.message_id}
                message={message}
                showProject
                onClick={() => onBroadcast(message)}
              />
            ))}
          </div>
        ) : <EmptyState icon={Inbox} title="No broadcasts yet" body="Project broadcasts will appear here as agents publish plans and status updates." />}
      </section>
    </div>
  );
}
