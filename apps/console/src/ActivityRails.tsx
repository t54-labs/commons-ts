import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  ChevronRight,
  CircleDot,
  Inbox,
  KeyRound,
  LockKeyhole,
  Radio,
  Send,
  X,
  type LucideIcon,
} from "lucide-react";
import {EmptyState} from "./ConsoleCards";
import {eventSummary, eventTone, formatClock} from "./display-format";
import type {
  ActivityCalendarDay,
  ActivityEvent,
  DayActivity,
  DayActivityEvent,
  WorkspaceBroadcast,
} from "./types";

function eventIcon(type: string): LucideIcon {
  if (type.startsWith("lease")) return LockKeyhole;
  if (type.startsWith("message")) return Send;
  if (type.startsWith("task")) return CircleDot;
  if (type.startsWith("agent")) return Bot;
  return Activity;
}

function calendarHeatLevel(total: number): number {
  if (total <= 0) return 0;
  if (total <= 2) return 1;
  if (total <= 5) return 2;
  if (total <= 11) return 3;
  return 4;
}

function calendarDayTitle(label: string, day: ActivityCalendarDay | undefined): string {
  if (!day || !day.total) return `${label}: no coordination activity`;
  const parts = [
    day.tasks && `${day.tasks} task ${day.tasks === 1 ? "event" : "events"}`,
    day.messages && `${day.messages} ${day.messages === 1 ? "message" : "messages"}`,
    day.leases && `${day.leases} lease ${day.leases === 1 ? "event" : "events"}`,
    day.agents && `${day.agents} agent ${day.agents === 1 ? "event" : "events"}`,
    day.other && `${day.other} other`,
  ].filter(Boolean);
  return `${label}: ${day.total} ${day.total === 1 ? "event" : "events"} — ${parts.join(", ")}`;
}

function utcCalendarDate(value: string): Date {
  return new Date(`${value}T12:00:00Z`);
}

function fallbackUtcCalendar(todayKey: string): ActivityCalendarDay[] {
  const today = utcCalendarDate(todayKey);
  return Array.from({length: 7}, (_, index) => {
    const date = new Date(today);
    date.setUTCDate(today.getUTCDate() - 6 + index);
    return {
      date: date.toISOString().slice(0, 10),
      total: 0,
      tasks: 0,
      messages: 0,
      leases: 0,
      agents: 0,
      other: 0,
    };
  });
}

function RailHeader({
  live,
  calendar,
  selectedDay = null,
  onSelectDay,
}: {
  live: boolean;
  calendar?: ActivityCalendarDay[] | null;
  selectedDay?: string | null;
  onSelectDay?: (date: string) => void;
}) {
  const todayKey = new Date().toISOString().slice(0, 10);
  const today = utcCalendarDate(todayKey);
  const days = calendar?.length ? calendar.slice(-7) : fallbackUtcCalendar(todayKey);
  const monthDay = new Intl.DateTimeFormat("en", {month: "short", day: "numeric", timeZone: "UTC"});
  const weekday = new Intl.DateTimeFormat("en", {weekday: "long", timeZone: "UTC"});
  return (
    <>
      <div className="activity-rail__header">
        <div><strong>{monthDay.format(today)}</strong><span>{weekday.format(today)} · UTC</span></div>
        <span className={`live-state ${live ? "live-state--on" : ""}`}><Radio size={14} />{live ? "Live" : "Reconnecting"}</span>
      </div>
      <div className="activity-calendar" aria-label="Coordination activity over the last seven days" role="group">
        {days.map((day) => {
          const date = utcCalendarDate(day.date);
          const label = monthDay.format(date);
          const classes = [
            day.date === todayKey ? "selected" : "",
            selectedDay === day.date ? "viewing" : "",
          ].filter(Boolean).join(" ");
          return (
            <button
              className={classes || undefined}
              type="button"
              key={day.date}
              title={calendarDayTitle(label, day)}
              aria-pressed={selectedDay === day.date}
              aria-label={`Show activity for ${label}`}
              onClick={onSelectDay ? () => onSelectDay(day.date) : undefined}
              disabled={!onSelectDay}
            >
              <small>{new Intl.DateTimeFormat("en", {weekday: "narrow", timeZone: "UTC"}).format(date)}</small>
              {date.getUTCDate()}
              <i className={`calendar-heat calendar-heat--${calendarHeatLevel(day?.total || 0)}`} aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </>
  );
}

const DAY_GROUPS: Array<{
  key: Exclude<keyof DayActivity["totals"], "total">;
  label: string;
  icon: LucideIcon;
  match: (type: string) => boolean;
}> = [
  {key: "tasks", label: "Tasks", icon: CircleDot, match: (type) => type.startsWith("task")},
  {key: "messages", label: "Messages", icon: Send, match: (type) => type.startsWith("message")},
  {key: "leases", label: "Resources", icon: KeyRound, match: (type) => type.startsWith("lease") || type.startsWith("deploy") || type.startsWith("operation")},
  {key: "agents", label: "Agents", icon: Bot, match: (type) => type.startsWith("agent")},
  {key: "other", label: "Other", icon: Activity, match: () => true},
];

export function DaySummaryRail({
  date,
  detail,
  loading,
  error,
  live,
  calendar,
  showProject,
  onSelectDay,
  onClose,
  onEvent,
  onLoadMore,
}: {
  date: string;
  detail: DayActivity | null;
  loading: boolean;
  error: string;
  live: boolean;
  calendar?: ActivityCalendarDay[] | null;
  showProject: boolean;
  onSelectDay: (date: string) => void;
  onClose: () => void;
  onEvent: (event: DayActivityEvent) => void;
  onLoadMore: () => void;
}) {
  const label = new Intl.DateTimeFormat("en", {
    weekday: "long",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(utcCalendarDate(date));
  const groups = DAY_GROUPS.map((group) => ({...group, events: [] as DayActivityEvent[]}));
  (detail?.events || []).forEach((event) => {
    const group = groups.find((candidate) => candidate.match(event.event_type));
    if (group) group.events.push(event);
  });
  const populated = groups.filter((group) => group.events.length);
  return (
    <aside className="activity-rail" aria-label={`Coordination activity on ${label}`}>
      <RailHeader live={live} calendar={calendar} selectedDay={date} onSelectDay={onSelectDay} />
      <div className="timeline-heading"><span>{label}</span><button className="day-summary__close" type="button" onClick={onClose}>Back to live <X size={12} /></button></div>
      {loading && !detail ? (
        <div className="rail-skeleton" aria-hidden="true"><span /><span /><span /><span /></div>
      ) : error && !detail ? (
        <EmptyState icon={AlertTriangle} title="Day unavailable" body={error} />
      ) : !detail || !detail.totals.total ? (
        <EmptyState icon={Activity} title="A quiet day" body={`No coordination events were recorded on ${label}.`} />
      ) : (
        <div className="day-summary">
          {populated.map((group) => {
            const GroupIcon = group.icon;
            return (
              <section className="day-summary__group" key={group.key} aria-label={`${group.label} events`}>
                <div className="day-summary__group-heading"><GroupIcon size={14} /><span>{group.label}</span><small>{detail.totals[group.key]}</small></div>
                {group.events.map((event) => (
                  <button className={`day-summary__event day-summary__event--${eventTone(event.event_type)}`} type="button" key={event.event_id} onClick={() => onEvent(event)}>
                    <span className="day-summary__body">
                      <strong>{event.actor_handle ? `@${event.actor_handle}` : event.actor_agent_id || "Relay"}</strong>
                      <span>{eventSummary(event)}</span>
                      <small>{showProject && event.project_display_name ? `${event.project_display_name} · ` : ""}{formatClock(event.created_at)}</small>
                    </span>
                    <ChevronRight size={13} />
                  </button>
                ))}
              </section>
            );
          })}
          {detail.page.next_cursor && (
            <div className="day-summary__window">
              <span>Showing {detail.events.length} of {detail.totals.total} events</span>
              <button type="button" onClick={onLoadMore} disabled={loading}>{loading ? "Loading..." : "Load older"}</button>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}

export function ActivityRail({
  events,
  live,
  calendar,
  selectedDay,
  onSelectDay,
  onEvent,
}: {
  events: ActivityEvent[];
  live: boolean;
  calendar?: ActivityCalendarDay[] | null;
  selectedDay?: string | null;
  onSelectDay?: (date: string) => void;
  onEvent: (event: ActivityEvent) => void;
}) {
  return (
    <aside className="activity-rail" aria-label="Project activity timeline">
      <RailHeader live={live} calendar={calendar} selectedDay={selectedDay} onSelectDay={onSelectDay} />
      <div className="timeline-heading"><span>Project activity</span><small>{events.length} recent events</small></div>
      <div className="timeline">
        {events.length ? events.slice(0, 30).map((event) => {
          const Icon = eventIcon(event.event_type);
          return (
            <article className="timeline-event" key={event.event_id}>
              <time dateTime={event.created_at}>{formatClock(event.created_at)}</time>
              <div className="timeline-event__line"><span /></div>
              <button className={`timeline-event__card timeline-event__card--${eventTone(event.event_type)}`} type="button" onClick={() => onEvent(event)}>
                <Icon size={15} />
                <span><strong>{event.actor_handle ? `@${event.actor_handle}` : event.actor_agent_id || "Relay"}</strong><small>{eventSummary(event)}</small></span>
                <ChevronRight size={13} />
              </button>
            </article>
          );
        }) : <EmptyState icon={Activity} title="No activity yet" body="Relay events will stream into this timeline." />}
      </div>
    </aside>
  );
}

export function WorkspaceBroadcastRail({
  broadcasts,
  live,
  calendar,
  selectedDay,
  onSelectDay,
  onBroadcast,
}: {
  broadcasts: WorkspaceBroadcast[];
  live: boolean;
  calendar?: ActivityCalendarDay[] | null;
  selectedDay?: string | null;
  onSelectDay?: (date: string) => void;
  onBroadcast: (message: WorkspaceBroadcast) => void;
}) {
  return (
    <aside className="activity-rail" aria-label="Workspace broadcasts">
      <RailHeader live={live} calendar={calendar} selectedDay={selectedDay} onSelectDay={onSelectDay} />
      <div className="timeline-heading"><span>Workspace broadcasts</span><small>{broadcasts.length} recent</small></div>
      <div className="workspace-broadcast-list">
        {broadcasts.length ? broadcasts.map((message) => (
          <button className="workspace-broadcast-card" type="button" key={message.message_id} onClick={() => onBroadcast(message)}>
            <span className="workspace-broadcast-card__top"><span>{message.project_display_name}</span><time dateTime={message.created_at}>{formatClock(message.created_at)}</time></span>
            <strong>{message.sender_handle ? `@${message.sender_handle}` : message.sender_agent_id || "Relay"}</strong>
            <span>{message.body}</span>
            <small>{message.acked_count}/{message.audience_count} acknowledged <ArrowRight size={12} /></small>
          </button>
        )) : <EmptyState icon={Inbox} title="No broadcasts yet" body="Project-wide messages will appear here." />}
      </div>
    </aside>
  );
}

export function ProjectActivityPlaceholder({live, loading}: {live: boolean; loading: boolean}) {
  return (
    <aside className="activity-rail" aria-label={loading ? "Loading project activity" : "Project activity unavailable"}>
      <RailHeader live={live} />
      <div className="timeline-heading"><span>Project activity</span><small>{loading ? "Loading" : "Unavailable"}</small></div>
      {loading ? (
        <div className="rail-skeleton" aria-hidden="true"><span /><span /><span /><span /></div>
      ) : (
        <EmptyState icon={Activity} title="Project activity unavailable" body="Retry the Project request to load its activity timeline." />
      )}
    </aside>
  );
}
