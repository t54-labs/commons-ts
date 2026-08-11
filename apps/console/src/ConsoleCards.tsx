import {
  ArrowRight,
  Boxes,
  CircleDot,
  KeyRound,
  MessageSquareText,
  Send,
  type LucideIcon,
} from "lucide-react";
import type {ReactNode} from "react";
import {
  agentLabel,
  agentWorkState,
  formatRelative,
  presenceName,
  sentenceCase,
  taskTone,
} from "./display-format";
import type {Agent, Message, ProjectSummary, Task, WorkspaceBroadcast} from "./types";

export function StatusBadge({status}: {status: string}) {
  return (
    <span className={`status-badge status-badge--${taskTone(status)}`}>
      {sentenceCase(status)}
    </span>
  );
}

export function PresenceLabel({presence}: {presence: Agent["presence"]}) {
  return (
    <span className={`presence-label presence-label--${presence}`}>
      <span className={`presence-dot presence-dot--${presence}`} />
      {presenceName(presence)}
    </span>
  );
}

export function AgentAvatar({
  agent,
  size = "medium",
}: {
  agent: Agent;
  size?: "small" | "medium" | "large";
}) {
  const seed = (agent.handle || agent.name || agent.agent_id).replace(/[^a-zA-Z0-9]/g, "");
  const initials = seed.slice(0, 2).toUpperCase() || "AG";
  return (
    <span
      className={`agent-avatar agent-avatar--${size} agent-avatar--${agent.runtime}`}
      aria-hidden="true"
    >
      {initials}
      <span className={`presence-dot presence-dot--${agent.presence}`} />
    </span>
  );
}

export function MetricButton({
  label,
  value,
  detail,
  tone,
  icon: Icon,
  onClick,
  pressed = false,
}: {
  label: string;
  value: ReactNode;
  detail: string;
  tone: string;
  icon: LucideIcon;
  onClick: () => void;
  pressed?: boolean;
}) {
  return (
    <button
      className={`metric metric--${tone}`}
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      aria-label={`${label}: ${detail}`}
    >
      <span className="metric__top"><Icon size={16} /><span>{label}</span></span>
      <strong>{value}</strong>
      <span className="metric__detail">
        <span className="metric__detail-copy">{detail}</span><ArrowRight size={13} />
      </span>
    </button>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  body,
}: {
  icon: LucideIcon;
  title: string;
  body: string;
}) {
  return (
    <div className="empty-state">
      <Icon size={24} />
      <strong>{title}</strong>
      <span>{body}</span>
    </div>
  );
}

export function TaskProgress({task}: {task: Task}) {
  if (task.progress_percent == null) {
    return <span className="progress-unreported">Not reported</span>;
  }
  return (
    <div className="progress" aria-label={`${task.progress_percent}% reported progress`}>
      <div className="progress__track">
        <span style={{width: `${task.progress_percent}%`}} />
      </div>
      <span>{task.progress_percent}%</span>
    </div>
  );
}

export function TaskRow({task, onClick}: {task: Task; onClick?: () => void}) {
  return (
    <button className="task-row" type="button" onClick={onClick}>
      <span className={`task-row__marker task-row__marker--${taskTone(task.status)}`} />
      <span className="task-row__body">
        <span className="task-row__heading">
          <strong>{task.title}</strong><StatusBadge status={task.status} />
        </span>
        <span className="task-row__summary">
          {task.current_step || task.summary || "No current step reported"}
        </span>
        <span className="task-row__meta">
          <span>{task.owner?.handle ? `@${task.owner.handle}` : task.owner_agent_id || "Unassigned"}</span>
          <span>Updated {formatRelative(task.updated_at)}</span>
        </span>
      </span>
      <TaskProgress task={task} />
    </button>
  );
}

export function AgentCard({agent, onClick}: {agent: Agent; onClick: () => void}) {
  return (
    <button className="agent-card" type="button" onClick={onClick}>
      <span className="agent-card__identity">
        <AgentAvatar agent={agent} />
        <span>
          <strong>{agentLabel(agent)}</strong>
          <small>{agent.runtime} · {presenceName(agent.presence).toLowerCase()}</small>
        </span>
      </span>
      <span className="agent-card__task">
        <strong>{agentWorkState(agent)}</strong>
        <span>{agent.current_task?.current_step || agent.current_task?.title || "No active task reported"}</span>
      </span>
      <span className="agent-card__footer">
        <span><KeyRound size={14} /> {agent.active_lease_count}</span>
        <span><MessageSquareText size={14} /> {agent.message_count}</span>
        <ArrowRight size={15} />
      </span>
    </button>
  );
}

export function BroadcastPreview({
  message,
  onClick,
  showProject = false,
}: {
  message: Message | WorkspaceBroadcast;
  onClick: () => void;
  showProject?: boolean;
}) {
  const projectName = "project_display_name" in message
    ? message.project_display_name
    : "Project broadcast";
  return (
    <button className="broadcast-preview" type="button" onClick={onClick}>
      <span className="broadcast-preview__icon"><Send size={16} /></span>
      <span className="broadcast-preview__body">
        <span>
          <strong>{message.sender_handle ? `@${message.sender_handle}` : message.sender_agent_id || "Relay"}</strong>
          <small>{showProject ? projectName : sentenceCase(message.message_type)}</small>
        </span>
        <span>{message.body}</span>
        <small>{formatRelative(message.created_at)} · {message.acked_count}/{message.audience_count} acknowledged</small>
      </span>
      <ArrowRight size={15} />
    </button>
  );
}

export function ProjectCard({project, onClick}: {project: ProjectSummary; onClick: () => void}) {
  return (
    <button className="project-card" type="button" onClick={onClick}>
      <span className="project-card__heading">
        <span><Boxes size={17} /><strong>{project.display_name}</strong></span>
        <ArrowRight size={16} />
      </span>
      <span className="project-card__description">
        {project.description || "Private Relay project"}
      </span>
      <span className="project-card__ratio">
        <strong>{project.active_agent_count}</strong><span>/</span><strong>{project.agent_count}</strong>
        <small>active / registered</small>
      </span>
      <span className="project-card__stats">
        <span><CircleDot size={13} />{project.active_task_count} tasks</span>
        <span><MessageSquareText size={13} />{project.broadcast_count} broadcasts</span>
        <span><KeyRound size={13} />{project.active_lease_count} leases</span>
      </span>
      <span className="project-card__footer">
        <span>{project.blocked_task_count ? `${project.blocked_task_count} blocked` : "No blockers"}</span>
        <time dateTime={project.last_activity_at}>{formatRelative(project.last_activity_at)}</time>
      </span>
    </button>
  );
}
