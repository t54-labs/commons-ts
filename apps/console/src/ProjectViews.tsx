import {
  ArrowRight,
  Bot,
  Check,
  CircleDot,
  Inbox,
  KeyRound,
  Radio,
  Send,
  Users,
  Waypoints,
} from "lucide-react";
import {
  AgentAvatar,
  AgentCard,
  BroadcastPreview,
  EmptyState,
  PresenceLabel,
  StatusBadge,
  TaskRow,
} from "./ConsoleCards";
import {FilterTabs, PageControls} from "./ConsoleControls";
import type {
  AgentFilter,
  PagedViewProps,
  ResourceFilter,
  TaskFilter,
} from "./console-view-contracts";
import {
  agentLabel,
  agentWorkState,
  formatClock,
  formatRelative,
  isActiveTask,
  sentenceCase,
} from "./display-format";
import type {
  Agent,
  ConsoleView,
  Lease,
  Message,
  ProjectOverviewDetail,
  Task,
} from "./types";

export function ProjectOverviewView({
  detail,
  onAgent,
  onNavigate,
  onBroadcast,
}: {
  detail: ProjectOverviewDetail;
  onAgent: (agent: Agent) => void;
  onNavigate: (view: ConsoleView) => void;
  onBroadcast: (message: Message) => void;
}) {
  const activeTasks = detail.tasks.filter(isActiveTask);
  const activeAgents = detail.agents.filter((agent) => agent.presence !== "offline");
  return (
    <div className="view-stack">
      <div className="overview-grid">
        <button className="coordination-image" type="button" onClick={() => onNavigate("agents")}>
          <img src="/app/commons-architecture.png" alt="White interconnected walkways" />
          <span className="coordination-image__label">
            <Waypoints size={18} />
            <span className="coordination-image__agent-summary">
              <strong>{detail.project.active_agent_count} / {detail.project.agent_count}</strong>
              <span>active / registered agents</span>
            </span>
            <ArrowRight size={14} />
          </span>
        </button>
        <button
          className="coordination-signal"
          type="button"
          onClick={() => onNavigate("resources")}
        >
          <span className="coordination-signal__header"><span>Coordination signal</span><Radio size={17} /></span>
          <strong>{detail.project.blocked_task_count === 0 ? "Clear" : `${detail.project.blocked_task_count} blocked`}</strong>
          <span className="coordination-signal__copy">
            {detail.project.active_lease_count} active leases across {detail.project.active_task_count} current tasks.
          </span>
          <span className="signal-bars" aria-hidden="true">
            {[44, 68, 52, 88, 62, 76, 56, 92].map((height, index) => (
              <span key={index} style={{height: `${height}%`}} />
            ))}
          </span>
          <ArrowRight className="coordination-signal__arrow" size={16} />
        </button>
      </div>

      <section className="content-section" aria-labelledby="project-broadcasts-title">
        <div className="section-heading">
          <div><h2 id="project-broadcasts-title">Project broadcasts</h2><p>Plans and status shared with every Agent in this Project.</p></div>
          <button className="section-action" type="button" onClick={() => onNavigate("broadcasts")}>View all <ArrowRight size={13} /></button>
        </div>
        {detail.broadcasts.length ? (
          <div className="broadcast-preview-grid">
            {detail.broadcasts.slice(0, 3).map((message) => (
              <BroadcastPreview
                key={message.message_id}
                message={message}
                onClick={() => onBroadcast(message)}
              />
            ))}
          </div>
        ) : <EmptyState icon={Inbox} title="No project broadcasts" body="Plans and project-wide status updates will appear here." />}
      </section>

      <section className="content-section" aria-labelledby="active-agents-title">
        <div className="section-heading">
          <div><h2 id="active-agents-title">Active agents</h2><p>Online and idle Agents with a recent Relay heartbeat.</p></div>
          <button className="section-action" type="button" onClick={() => onNavigate("agents")}>{detail.project.active_agent_count} active · {detail.project.agent_count} registered <ArrowRight size={13} /></button>
        </div>
        {activeAgents.length ? (
          <div className="agent-card-grid">
            {activeAgents.slice(0, 4).map((agent) => (
              <AgentCard agent={agent} onClick={() => onAgent(agent)} key={agent.agent_id} />
            ))}
          </div>
        ) : <EmptyState icon={Bot} title="No active agents" body="Registered Agents remain discoverable in the Agent directory while their presence is offline." />}
      </section>

      <section className="content-section" aria-labelledby="current-work-title">
        <div className="section-heading">
          <div><h2 id="current-work-title">Current work</h2><p>Explicit Agent reports, never inferred from message volume.</p></div>
          <button className="section-action" type="button" onClick={() => onNavigate("tasks")}>{detail.project.active_task_count} active <ArrowRight size={13} /></button>
        </div>
        {activeTasks.length
          ? <div className="task-rows">{activeTasks.slice(0, 5).map((task) => <TaskRow task={task} onClick={() => onNavigate("tasks")} key={task.task_id} />)}</div>
          : <EmptyState icon={Check} title="No active tasks" body="Completed and future tasks remain available in the Tasks view." />}
      </section>
    </div>
  );
}

export function AgentsView({
  agents,
  filter,
  onFilter,
  onAgent,
  ...paging
}: {
  agents: Agent[];
  filter: AgentFilter;
  onFilter: (filter: AgentFilter) => void;
  onAgent: (agent: Agent) => void;
} & PagedViewProps) {
  return (
    <div className="directory-view">
      <div className="view-toolbar">
        <FilterTabs label="Filter agents" value={filter} onChange={onFilter} options={[
          {value: "active", label: "Active"},
          {value: "all", label: "All"},
          {value: "online", label: "Online"},
          {value: "idle", label: "Idle"},
          {value: "offline", label: "Offline"},
        ]} />
        <span>{agents.length} on this page</span>
      </div>
      {agents.length ? (
        <div className="directory-list">{agents.map((agent) => (
          <button className="directory-row" type="button" key={agent.agent_id} onClick={() => onAgent(agent)}>
            <AgentAvatar agent={agent} />
            <span className="directory-row__identity"><strong>{agentLabel(agent)}</strong><small>{agent.name || agent.agent_id}</small></span>
            <span className="directory-row__runtime"><strong>{agent.runtime}</strong><small>{agent.workspace || "Workspace hidden"}</small></span>
            <span className="directory-row__work"><strong>{agent.current_task?.title || agentWorkState(agent)}</strong><small>{agent.current_task?.current_step || "No declared task"}</small></span>
            <span className="directory-row__presence"><PresenceLabel presence={agent.presence} /><small>{formatRelative(agent.last_seen_at)}</small></span>
            <ArrowRight size={16} />
          </button>
        ))}</div>
      ) : <EmptyState icon={Users} title="No matching agents" body="Change the presence filter or search for another Agent." />}
      <PageControls {...paging} />
    </div>
  );
}

export function TasksView({
  tasks,
  filter,
  onFilter,
  ...paging
}: {
  tasks: Task[];
  filter: TaskFilter;
  onFilter: (filter: TaskFilter) => void;
} & PagedViewProps) {
  return (
    <div className="directory-view">
      <div className="view-toolbar">
        <FilterTabs label="Filter tasks" value={filter} onChange={onFilter} options={[
          {value: "all", label: "All"},
          {value: "active", label: "Active"},
          {value: "blocked", label: "Blocked"},
        ]} />
        <span>{tasks.length} on this page</span>
      </div>
      {tasks.length
        ? <div className="task-rows task-rows--full">{tasks.map((task) => <TaskRow task={task} key={task.task_id} />)}</div>
        : <EmptyState icon={CircleDot} title="No matching tasks" body="Change the task filter or search for another task." />}
      <PageControls {...paging} />
    </div>
  );
}

export function BroadcastsView({
  broadcasts,
  onMessage,
  ...paging
}: {
  broadcasts: Message[];
  onMessage: (message: Message) => void;
} & PagedViewProps) {
  return (
    <div className="directory-view">
      {broadcasts.length ? <div className="message-list">{broadcasts.map((message) => (
        <button className="message-row" type="button" key={message.message_id} onClick={() => onMessage(message)}>
          <span className={`message-row__icon message-row__icon--${message.message_type}`}><Send size={17} /></span>
          <span className="message-row__body">
            <span className="message-row__heading"><strong>{message.sender_handle ? `@${message.sender_handle}` : message.sender_agent_id || "System"}</strong><span>to Project broadcast</span></span>
            <span className="message-row__copy">{message.body}</span>
            <span className="message-row__meta"><span>{sentenceCase(message.message_type)}</span><span>{message.acked_count}/{message.audience_count} acknowledged</span></span>
          </span>
          <time dateTime={message.created_at}>{formatClock(message.created_at)}</time>
          <ArrowRight size={15} />
        </button>
      ))}</div> : <EmptyState icon={Inbox} title="No matching broadcasts" body="Project-wide plans and status updates appear here. Direct messages stay in Agent details." />}
      <PageControls {...paging} />
    </div>
  );
}

export function ResourcesView({
  leases,
  filter,
  onFilter,
  ...paging
}: {
  leases: Lease[];
  filter: ResourceFilter;
  onFilter: (filter: ResourceFilter) => void;
} & PagedViewProps) {
  return (
    <div className="directory-view">
      <div className="view-toolbar">
        <FilterTabs label="Filter resources" value={filter} onChange={onFilter} options={[
          {value: "active", label: "Active"},
          {value: "all", label: "All"},
        ]} />
        <span>{leases.length} on this page</span>
      </div>
      {leases.length ? <div className="lease-list">{leases.map((lease) => (
        <article className="lease-row" key={lease.lease_id}>
          <div className={`lease-row__state lease-row__state--${lease.effective_state}`}><KeyRound size={17} /></div>
          <div className="lease-row__resource"><strong>{lease.canonical_resource_id}</strong><span>{lease.reason || "No reason supplied"}</span></div>
          <div><span className="table-label">Mode</span><strong>{sentenceCase(lease.mode)}</strong></div>
          <div><span className="table-label">Holder</span><strong>{lease.holder_handle ? `@${lease.holder_handle}` : lease.holder_agent_id || "Unknown"}</strong></div>
          <div><span className="table-label">Epoch</span><strong>{lease.fencing_epoch}</strong></div>
          <StatusBadge status={lease.effective_state} />
        </article>
      ))}</div> : <EmptyState icon={KeyRound} title="No matching resource leases" body="Lease activity appears when Agents coordinate shared operations." />}
      <PageControls {...paging} />
    </div>
  );
}
