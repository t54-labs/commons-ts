import {
  Bot,
  Boxes,
  CircleDot,
  KeyRound,
  LayoutDashboard,
  MessageSquareText,
  type LucideIcon,
} from "lucide-react";
import type {ConsoleView, ProjectSummary} from "./types";

export const PROJECT_NAV_ITEMS: Array<{id: ConsoleView; label: string; icon: LucideIcon}> = [
  {id: "overview", label: "Overview", icon: LayoutDashboard},
  {id: "agents", label: "Agents", icon: Bot},
  {id: "tasks", label: "Tasks", icon: CircleDot},
  {id: "broadcasts", label: "Broadcasts", icon: MessageSquareText},
  {id: "resources", label: "Resources", icon: KeyRound},
];

export function ProjectStrip({
  projects,
  projectId,
  onWorkspace,
  onProject,
}: {
  projects: ProjectSummary[];
  projectId: string;
  onWorkspace: () => void;
  onProject: (projectId: string) => void;
}) {
  return (
    <nav className="project-strip" aria-label="Switch project">
      <button type="button" className={!projectId ? "project-strip__item project-strip__item--active" : "project-strip__item"} onClick={onWorkspace}><Boxes size={15} />All projects</button>
      {projects.map((project) => (
        <button type="button" className={projectId === project.project_id ? "project-strip__item project-strip__item--active" : "project-strip__item"} onClick={() => onProject(project.project_id)} key={project.project_id}>
          <span className={project.active_agent_count ? "project-strip__signal project-strip__signal--active" : "project-strip__signal"} />
          {project.display_name}
        </button>
      ))}
    </nav>
  );
}

export function ProjectTabs({view, onView}: {view: ConsoleView; onView: (view: ConsoleView) => void}) {
  return (
    <nav className="project-tabs" aria-label="Project views">
      {PROJECT_NAV_ITEMS.map(({id, label, icon: Icon}) => (
        <button type="button" className={view === id ? "project-tab project-tab--active" : "project-tab"} onClick={() => onView(id)} aria-current={view === id ? "page" : undefined} key={id}>
          <Icon size={15} />{label}
        </button>
      ))}
    </nav>
  );
}
