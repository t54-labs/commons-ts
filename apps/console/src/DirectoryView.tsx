import {AlertTriangle, Bot, Boxes, RefreshCw, Users} from "lucide-react";
import {useMemo, useState} from "react";
import {AgentAvatar, EmptyState, MetricButton, PresenceLabel} from "./ConsoleCards";
import {FilterTabs} from "./ConsoleControls";
import {agentLabel, formatRelative} from "./display-format";
import type {
  Agent,
  DirectoryAgent,
  DirectoryProjectSummary,
  DirectorySnapshot,
  DirectoryUser,
} from "./types";

type DirectoryMode = "projects" | "agents" | "people";

function userInitials(user: DirectoryUser): string {
  const source = (user.user_name || user.user_slug || "?").trim();
  const pieces = source.split(/[\s-]+/).filter(Boolean);
  if (!pieces.length) return "?";
  if (pieces.length === 1) return pieces[0].slice(0, 2).toUpperCase();
  return `${pieces[0][0]}${pieces[pieces.length - 1][0]}`.toUpperCase();
}

function DirectoryUserRow({user, onProject}: {
  user: DirectoryUser;
  onProject: (projectId: string) => void;
}) {
  return (
    <tr>
      <td>
        <span className="directory-user">
          <span className={`directory-user__avatar ${user.user_slug ? "" : "directory-user__avatar--unknown"}`} aria-hidden="true">{userInitials(user)}</span>
          <span className="directory-user__identity">
            <strong>{user.user_name || "Unattributed"}</strong>
            <small>{user.user_slug ? `@${user.user_slug}-*` : "Legacy Agents without a Commons user"}</small>
          </span>
        </span>
      </td>
      <td>
        <span className="directory-project-chips">
          {user.projects.map((project) => (
            <button className="directory-project-chip" type="button" key={project.project_id} onClick={() => onProject(project.project_id)} title={`Open ${project.display_name}`}>
              <span className={project.active_agent_count ? "project-strip__signal project-strip__signal--active" : "project-strip__signal"} />
              {project.display_name}
              <small>{project.active_agent_count}/{project.agent_count}</small>
            </button>
          ))}
        </span>
      </td>
      <td className="directory-cell--count"><strong>{user.active_agent_count}</strong><span> / {user.agent_count}</span><small>active / registered</small></td>
      <td className="directory-cell--runtimes">{user.runtimes.map((runtime) => <span className="runtime-chip" key={runtime}>{runtime}</span>)}</td>
      <td className="directory-cell--seen"><span className={`presence-dot presence-dot--${user.active_agent_count ? "online" : "offline"}`} />{formatRelative(user.last_seen_at)}</td>
    </tr>
  );
}

function DirectoryAgentRow({
  agent,
  onAgent,
  onProject,
}: {
  agent: DirectoryAgent;
  onAgent: (projectId: string, agent: Agent) => void;
  onProject: (projectId: string) => void;
}) {
  return (
    <tr>
      <td>
        <button className="directory-entity" type="button" onClick={() => onAgent(agent.project_id, agent)} title={`Open ${agentLabel(agent)}`}>
          <AgentAvatar agent={agent} size="small" />
          <span className="directory-user__identity"><strong>{agentLabel(agent)}</strong><small>{agent.name || agent.agent_id}</small></span>
        </button>
      </td>
      <td><span className="directory-user__identity"><strong>{agent.user_name || "Unattributed"}</strong><small>{agent.user_slug ? `@${agent.user_slug}-*` : "No Commons user recorded"}</small></span></td>
      <td>
        <button className="directory-project-chip" type="button" onClick={() => onProject(agent.project_id)} title={`Open ${agent.project_display_name}`}>
          <span className={agent.presence !== "offline" ? "project-strip__signal project-strip__signal--active" : "project-strip__signal"} />
          {agent.project_display_name}
        </button>
      </td>
      <td className="directory-cell--runtimes"><span className="runtime-chip">{agent.runtime}</span></td>
      <td className="directory-cell--seen"><span className="directory-presence"><PresenceLabel presence={agent.presence} /><small>{formatRelative(agent.last_seen_at)}</small></span></td>
    </tr>
  );
}

function DirectoryProjectRow({
  project,
  onProject,
}: {
  project: DirectoryProjectSummary;
  onProject: (projectId: string) => void;
}) {
  return (
    <tr>
      <td>
        <button className="directory-entity" type="button" onClick={() => onProject(project.project_id)} title={`Open ${project.display_name}`}>
          <span className="directory-project-icon" aria-hidden="true"><Boxes size={16} /></span>
          <span className="directory-user__identity"><strong>{project.display_name}</strong><small>{project.description || project.project_id}</small></span>
        </button>
      </td>
      <td>
        <span className="directory-project-chips">
          {project.user_names.map((name) => <span className="people-chip" key={name}>{name}</span>)}
          {project.unattributed_agent_count > 0 && <span className="people-chip people-chip--muted">{project.unattributed_agent_count} unattributed</span>}
          {!project.user_names.length && !project.unattributed_agent_count && <span className="people-chip people-chip--muted">No participants</span>}
        </span>
      </td>
      <td className="directory-cell--count"><strong>{project.active_agent_count}</strong><span> / {project.agent_count}</span><small>active / registered</small></td>
      <td className="directory-cell--count"><strong>{project.active_task_count}</strong><span> / {project.task_count}</span><small>{project.blocked_task_count ? `${project.blocked_task_count} blocked` : "active / total"}</small></td>
      <td className="directory-cell--seen"><span className={`presence-dot presence-dot--${project.active_agent_count ? "online" : "offline"}`} />{formatRelative(project.last_activity_at)}</td>
    </tr>
  );
}

const DIRECTORY_MODES: Array<{value: DirectoryMode; label: string}> = [
  {value: "projects", label: "Projects"},
  {value: "agents", label: "Agents"},
  {value: "people", label: "People"},
];

const DIRECTORY_COPY: Record<DirectoryMode, {title: string; description: string}> = {
  projects: {title: "Projects", description: "Every coordination scope on this Relay and the people participating in it."},
  agents: {title: "Agents", description: "Every registered Agent and the human who controls it."},
  people: {title: "People", description: "Everyone participating in this workspace, grouped from human-attributed Agent identity."},
};

export function DirectoryView({
  directory,
  loading,
  error,
  query,
  onRetry,
  onProject,
  onAgent,
}: {
  directory: DirectorySnapshot | null;
  loading: boolean;
  error: string;
  query: string;
  onRetry: () => void;
  onProject: (projectId: string) => void;
  onAgent: (projectId: string, agent: Agent) => void;
}) {
  const [mode, setMode] = useState<DirectoryMode>("people");
  const users = useMemo(() => {
    if (!directory) return [];
    if (!query) return directory.users;
    return directory.users.filter((user) =>
      `${user.user_name || ""} ${user.user_slug || ""} ${user.runtimes.join(" ")} ${user.projects.map((project) => `${project.display_name} ${project.project_id}`).join(" ")}`
        .toLowerCase().includes(query),
    );
  }, [directory, query]);
  const agents = useMemo(() => {
    if (!directory) return [];
    if (!query) return directory.agents;
    return directory.agents.filter((agent) =>
      `${agent.handle || ""} ${agent.name || ""} ${agent.agent_id} ${agent.user_name || ""} ${agent.user_slug || ""} ${agent.runtime} ${agent.project_display_name} ${agent.project_id}`
        .toLowerCase().includes(query),
    );
  }, [directory, query]);
  const projects = useMemo(() => {
    if (!directory) return [];
    if (!query) return directory.projects;
    return directory.projects.filter((project) =>
      `${project.display_name} ${project.project_id} ${project.description || ""} ${project.user_names.join(" ")}`
        .toLowerCase().includes(query),
    );
  }, [directory, query]);

  if (!directory) {
    if (loading) {
      return <div className="content-skeleton" aria-label="Loading workspace directory" aria-busy="true"><span /><span /><span /></div>;
    }
    return (
      <div className="view-stack">
        <EmptyState icon={AlertTriangle} title="Directory unavailable" body={error || "Retry the directory request."} />
        <button className="primary-button" type="button" onClick={onRetry}><RefreshCw size={16} /> Retry</button>
      </div>
    );
  }

  const copy = DIRECTORY_COPY[mode];
  const shownCount = mode === "people" ? users.length : mode === "agents" ? agents.length : projects.length;
  return (
    <div className="view-stack directory-overview">
      <div className="metrics-row" aria-label="Directory summary">
        <MetricButton icon={Boxes} label="Projects" value={directory.totals.projects} detail="Coordination scopes on this Relay" tone="plain" onClick={() => setMode("projects")} pressed={mode === "projects"} />
        <MetricButton icon={Users} label="People" value={directory.totals.users} detail="Humans attributed to Agents" tone="teal" onClick={() => setMode("people")} pressed={mode === "people"} />
        <MetricButton icon={Bot} label="Active / registered" value={`${directory.totals.active_agents} / ${directory.totals.registered_agents}`} detail="Agents across all projects" tone="yellow" onClick={() => setMode("agents")} pressed={mode === "agents"} />
        <MetricButton icon={AlertTriangle} label="Unattributed" value={directory.totals.unattributed_agents} detail="Legacy Agents without a user" tone="coral" onClick={() => setMode("agents")} pressed={false} />
      </div>

      <section className="content-section" aria-labelledby="directory-table-title">
        <div className="section-heading">
          <div><h2 id="directory-table-title">{copy.title}</h2><p>{copy.description}</p></div>
          <span>{shownCount} shown</span>
        </div>
        <div className="view-toolbar">
          <FilterTabs label="Directory view" value={mode} options={DIRECTORY_MODES} onChange={setMode} />
        </div>
        {mode === "people" && (users.length ? (
          <div className="directory-table-wrap"><table className="directory-table">
            <thead><tr><th scope="col">User</th><th scope="col">Projects</th><th scope="col">Agents</th><th scope="col">Runtimes</th><th scope="col">Last seen</th></tr></thead>
            <tbody>{users.map((user) => <DirectoryUserRow user={user} onProject={onProject} key={user.user_slug || "unattributed"} />)}</tbody>
          </table></div>
        ) : <EmptyState icon={Users} title="No matching people" body="Clear the search or register Agents with a Commons user name." />)}
        {mode === "agents" && (agents.length ? (
          <div className="directory-table-wrap"><table className="directory-table">
            <thead><tr><th scope="col">Agent</th><th scope="col">Controlled by</th><th scope="col">Project</th><th scope="col">Runtime</th><th scope="col">Last seen</th></tr></thead>
            <tbody>{agents.map((agent) => <DirectoryAgentRow agent={agent} onAgent={onAgent} onProject={onProject} key={`${agent.project_id}:${agent.agent_id}`} />)}</tbody>
          </table></div>
        ) : <EmptyState icon={Bot} title="No matching agents" body="Clear the search or register an Agent on this Relay." />)}
        {mode === "projects" && (projects.length ? (
          <div className="directory-table-wrap"><table className="directory-table">
            <thead><tr><th scope="col">Project</th><th scope="col">People</th><th scope="col">Agents</th><th scope="col">Tasks</th><th scope="col">Last activity</th></tr></thead>
            <tbody>{projects.map((project) => <DirectoryProjectRow project={project} onProject={onProject} key={project.project_id} />)}</tbody>
          </table></div>
        ) : <EmptyState icon={Boxes} title="No matching projects" body="Clear the search to see every Relay project." />)}
      </section>
    </div>
  );
}
