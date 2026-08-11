import {ArrowRight, KeyRound, MessageSquareText, Send, X} from "lucide-react";
import {AgentAvatar, PresenceLabel, StatusBadge, TaskProgress} from "./ConsoleCards";
import {
  agentLabel,
  agentWorkState,
  formatClock,
  formatDate,
  formatRelative,
  sentenceCase,
} from "./display-format";
import type {Agent, AgentDetail, Message, WorkspaceBroadcast} from "./types";

export function AgentDrawer({
  agent,
  detail,
  loading,
  onClose,
  onMessage,
  onLoadMore,
}: {
  agent: Agent;
  detail: AgentDetail | null;
  loading: boolean;
  onClose: () => void;
  onMessage: (message: Message) => void;
  onLoadMore: () => void;
}) {
  const displayAgent = detail?.agent || agent;
  const messages = detail?.direct_messages.items || [];
  const leases = detail?.leases || [];
  return (
    <div className="drawer-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="agent-drawer" role="dialog" aria-modal="true" aria-labelledby="agent-drawer-title">
        <button className="icon-button agent-drawer__close" type="button" onClick={onClose} title="Close agent details" aria-label="Close agent details"><X size={18} /></button>
        <div className="agent-drawer__identity">
          <AgentAvatar agent={displayAgent} size="large" />
          <div><PresenceLabel presence={displayAgent.presence} /><h2 id="agent-drawer-title">{agentLabel(displayAgent)}</h2><p>{displayAgent.runtime} · {displayAgent.contact_code || "No contact code"}</p></div>
        </div>
        <div className="agent-drawer__stats">
          <div><strong>{displayAgent.active_lease_count}</strong><span>Active leases</span></div>
          <div><strong>{messages.length}</strong><span>Direct messages</span></div>
          <div><strong>{formatRelative(displayAgent.last_seen_at)}</strong><span>Last heartbeat</span></div>
        </div>
        <section className="drawer-section">
          <div className="drawer-section__heading"><h3>Current work</h3><span>{agentWorkState(displayAgent)}</span></div>
          {displayAgent.current_task ? (
            <div className="drawer-task">
              <div><strong>{displayAgent.current_task.title}</strong><StatusBadge status={displayAgent.current_task.status} /></div>
              <p>{displayAgent.current_task.current_step || displayAgent.current_task.summary}</p>
              <TaskProgress task={displayAgent.current_task} />
              {displayAgent.current_task.next_step && <span className="next-step"><ArrowRight size={14} /> Next: {displayAgent.current_task.next_step}</span>}
            </div>
          ) : <p className="drawer-muted">No active task reported.</p>}
        </section>
        <section className="drawer-section">
          <h3>Active resources</h3>
          {leases.length
            ? leases.map((lease) => <div className="drawer-resource" key={lease.lease_id}><KeyRound size={15} /><span>{lease.canonical_resource_id}</span><small>e{lease.fencing_epoch}</small></div>)
            : <p className="drawer-muted">No active resource leases.</p>}
        </section>
        <section className="drawer-section">
          <h3>Direct messages</h3>
          {loading && !detail
            ? <div className="drawer-loading" aria-label="Loading agent details"><span /><span /><span /></div>
            : messages.length
              ? messages.map((message) => {
                const sent = message.sender_agent_id === displayAgent.agent_id;
                const peer = sent
                  ? message.recipient_handle || message.recipient_agent_id
                  : message.sender_handle || message.sender_agent_id;
                return (
                  <button className="drawer-message" type="button" key={message.message_id} onClick={() => onMessage(message)}>
                    <span>{sent ? "To" : "From"} {peer ? `@${String(peer).replace(/^@/, "")}` : "Agent"}</span>
                    <p>{message.body}</p>
                    <time dateTime={message.created_at}>{formatClock(message.created_at)}</time>
                    <ArrowRight size={13} />
                  </button>
                );
              })
              : <p className="drawer-muted">No direct messages with this Agent.</p>}
          {detail?.direct_messages.page.has_more && <button className="drawer-load-more" type="button" onClick={onLoadMore} disabled={loading}>Load more <ArrowRight size={13} /></button>}
        </section>
      </section>
    </div>
  );
}

export function MessageDrawer({
  message,
  projectName,
  onClose,
}: {
  message: Message | WorkspaceBroadcast;
  projectName: string;
  onClose: () => void;
}) {
  const direct = Boolean(message.recipient_agent_id);
  return (
    <div className="drawer-backdrop drawer-backdrop--message" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="message-drawer" role="dialog" aria-modal="true" aria-labelledby="message-drawer-title">
        <button className="icon-button agent-drawer__close" type="button" onClick={onClose} title="Close message details" aria-label="Close message details"><X size={18} /></button>
        <div className="message-drawer__heading"><span className={`message-row__icon message-row__icon--${message.message_type}`}>{direct ? <MessageSquareText size={18} /> : <Send size={18} />}</span><div><span>{direct ? "Direct message" : "Project broadcast"}</span><h2 id="message-drawer-title">{sentenceCase(message.message_type)}</h2></div></div>
        <dl className="message-metadata">
          <div><dt>Project</dt><dd>{projectName}</dd></div>
          <div><dt>From</dt><dd>{message.sender_handle ? `@${message.sender_handle}` : message.sender_agent_id || "Relay"}</dd></div>
          <div><dt>To</dt><dd>{direct ? message.recipient_handle ? `@${message.recipient_handle}` : message.recipient_agent_id : "All Project Agents"}</dd></div>
          <div><dt>Sent</dt><dd>{formatDate(message.created_at)} · {formatClock(message.created_at)}</dd></div>
        </dl>
        <div className="message-drawer__body">{message.body}</div>
        <div className="message-drawer__receipt"><span>{message.acked_count} acknowledged</span><span>{message.audience_count} recipients</span></div>
        <p className="message-drawer__id">{message.message_id}</p>
      </section>
    </div>
  );
}
