import type Database from "better-sqlite3";
import {RelayError} from "../contracts/index.js";
import type {
  ConsoleActivityCalendarDay,
  ConsoleActivityEvent,
  ConsoleAgent,
  ConsoleAgentDetail,
  ConsoleAgentsPage,
  ConsoleDayActivity,
  ConsoleDirectoryAgent,
  ConsoleDirectoryProject,
  ConsoleDirectoryProjectSummary,
  ConsoleDirectorySnapshot,
  ConsoleDirectoryUser,
  ConsoleLease,
  ConsoleLeasesPage,
  ConsoleMessage,
  ConsoleMessagesPage,
  ConsoleOverview,
  ConsoleProjectDetail,
  ConsoleProjectOverviewDetail,
  ConsoleProjectSummary,
  ConsoleTask,
  ConsoleTasksPage,
  ConsoleVillageSnapshot,
  ConsoleWorkspace,
  ConsoleWorkspaceBroadcast,
} from "../contracts/index.js";
import {utcTimestamp} from "../core/index.js";
import type {DateFactory} from "../core/index.js";
import {relayPresence} from "./relay-presence.js";

const CONSOLE_VILLAGE_AGENT_LIMIT = 12;
const CONSOLE_VILLAGE_MESSAGE_LIMIT = 12;
const TERMINAL_TASK_STATUSES = new Set(["completed", "cancelled", "failed"]);

export type RelayConsoleMessageAudience = "all" | "broadcast" | "direct";
export type RelayConsoleAgentFilter = "active" | "all" | "online" | "idle" | "offline";
export type RelayConsoleTaskFilter = "all" | "active" | "blocked";
export type RelayConsoleLeaseFilter = "all" | "active";

export interface RelayConsoleListOptions {
  limit?: number;
  cursor?: string | null;
  filter?: string;
  query?: string;
}

export interface RelayConsoleDayOptions {
  projectId?: string | null;
  limit?: number;
  beforeEventId?: number | null;
}

export interface RelayConsoleOperations {
  consoleOverview(workspace: ConsoleWorkspace): ConsoleOverview;
  consoleProjects(): ConsoleProjectSummary[];
  consoleVillage(workspace: ConsoleWorkspace): ConsoleVillageSnapshot;
  consoleDirectory(workspace: ConsoleWorkspace): ConsoleDirectorySnapshot;
  consoleDayActivity(date: string, options?: RelayConsoleDayOptions): ConsoleDayActivity;
  consoleProject(projectId: string): ConsoleProjectDetail;
  consoleProjectSummary(projectId: string): ConsoleProjectSummary;
  consoleProjectOverview(projectId: string): ConsoleProjectOverviewDetail;
  consoleAgents(projectId: string): ConsoleAgent[];
  consoleAgentsPage(projectId: string, options?: RelayConsoleListOptions): ConsoleAgentsPage;
  consoleTasks(projectId: string, limit?: number): ConsoleTask[];
  consoleTasksPage(projectId: string, options?: RelayConsoleListOptions): ConsoleTasksPage;
  consoleMessages(
    projectId: string,
    limit?: number,
    audience?: RelayConsoleMessageAudience,
  ): ConsoleMessage[];
  consoleMessagesPage(
    projectId: string,
    audience: RelayConsoleMessageAudience,
    options?: RelayConsoleListOptions & {agentId?: string | null},
  ): ConsoleMessagesPage;
  consoleLeases(projectId: string, limit?: number): ConsoleLease[];
  consoleLeasesPage(projectId: string, options?: RelayConsoleListOptions): ConsoleLeasesPage;
  consoleActivity(
    projectId: string,
    limit?: number,
    afterEventId?: number | null,
  ): ConsoleActivityEvent[];
  consoleAgentDetail(
    projectId: string,
    agentId: string,
    options?: RelayConsoleListOptions,
  ): ConsoleAgentDetail;
  consoleEventsAfter(
    projectId: string | null,
    afterEventId: number,
    limit?: number,
  ): ConsoleActivityEvent[];
}

export interface CreateRelayConsoleOperationsOptions {
  database: Database.Database;
  now: DateFactory;
  nowSeconds: () => number;
  resolveProjectId(projectId: string): string;
}

interface ProjectRow {
  project_id: string;
  display_name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  last_activity_at: string;
}

interface AgentRow {
  project_id: string;
  agent_id: string;
  handle: string | null;
  contact_code: string | null;
  name: string | null;
  user_name: string | null;
  user_slug: string | null;
  runtime: string;
  host: string | null;
  workspace: string | null;
  task_id: string | null;
  status: string;
  registered_at: string;
  heartbeat_at: string;
}

interface TaskRow {
  task_id: string;
  project_id: string;
  title: string;
  summary: string | null;
  owner_agent_id: string | null;
  status: string;
  current_step: string | null;
  next_step: string | null;
  blocked_reason: string | null;
  progress_percent: number | null;
  version: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface MessageRow {
  console_rowid: number;
  message_id: string;
  project_id: string;
  thread_id: string;
  sender_agent_id: string | null;
  recipient_agent_id: string | null;
  sender_handle: string | null;
  recipient_handle: string | null;
  sender_runtime: string | null;
  message_type: string;
  audience_policy: string;
  body: string;
  acked_at: string | null;
  created_at: string;
  acked_count: number;
  audience_count: number;
}

interface WorkspaceBroadcastRow extends MessageRow {
  project_display_name: string;
}

interface LeaseRow {
  lease_id: string;
  project_id: string;
  resource_id: string;
  canonical_resource_id: string;
  mode: string;
  holder_agent_id: string | null;
  holder_handle: string | null;
  holder_runtime: string | null;
  reason: string | null;
  state: string;
  fencing_epoch: number;
  acquired_at: string;
  expires_at: number;
  released_at: string | null;
}

interface AuditRow {
  event_id: number;
  project_id: string | null;
  event_type: string;
  actor_agent_id: string | null;
  actor_handle?: string | null;
  actor_runtime?: string | null;
  resource_id: string | null;
  payload: string;
  created_at: string;
}

interface DayAuditRow extends AuditRow {
  project_display_name: string | null;
}

interface ConsoleCursor {
  v: 1;
  kind: string;
  position: Record<string, unknown>;
}

function effectiveLimit(value: number | undefined, fallback: number, maximum: number): number {
  const candidate = value ?? fallback;
  if (!Number.isFinite(candidate)) return fallback;
  return Math.max(1, Math.min(Math.trunc(candidate), maximum));
}

function parseAuditPayload(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? {...(parsed as Record<string, unknown>)}
      : {};
  } catch {
    return {};
  }
}

function encodeConsoleCursor(kind: string, position: Record<string, unknown>): string {
  const value: ConsoleCursor = {v: 1, kind, position};
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeConsoleCursor(cursor: string | null | undefined, kind: string): Record<string, unknown> {
  if (!cursor) return {};
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<ConsoleCursor>;
    if (
      value !== null &&
      typeof value === "object" &&
      value.v === 1 &&
      value.kind === kind &&
      value.position !== null &&
      typeof value.position === "object" &&
      !Array.isArray(value.position)
    ) {
      return {...value.position};
    }
  } catch {
    // Return the same stable contract for malformed encodings and payloads.
  }
  throw new RelayError("invalid Console cursor", {
    code: "invalid_cursor",
    remediation: "Use the next_cursor returned by the same Console view.",
  });
}

function pageMeta<T>(items: readonly T[], limit: number, nextCursor: string | null) {
  return {
    limit,
    returned_count: items.length,
    has_more: nextCursor !== null,
    next_cursor: nextCursor,
  };
}

function normalizedSearch(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function activityCategory(eventType: string): "tasks" | "messages" | "leases" | "agents" | "other" {
  if (eventType.startsWith("task")) return "tasks";
  if (eventType.startsWith("message")) return "messages";
  if (
    eventType.startsWith("lease") ||
    eventType.startsWith("deploy") ||
    eventType.startsWith("operation")
  ) {
    return "leases";
  }
  if (eventType.startsWith("agent")) return "agents";
  return "other";
}

function utcDayBounds(value: string): {normalized: string; startAt: string; endAt: string} {
  const normalized = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(normalized)) {
    throw new RelayError("invalid calendar date", {
      code: "invalid_calendar_date",
      remediation: "Pass date as YYYY-MM-DD.",
    });
  }
  const start = new Date(`${normalized}T00:00:00Z`);
  if (!Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== normalized) {
    throw new RelayError("invalid calendar date", {
      code: "invalid_calendar_date",
      remediation: "Pass date as YYYY-MM-DD.",
    });
  }
  const end = new Date(start.getTime() + 86_400_000);
  return {
    normalized,
    startAt: `${normalized}T00:00:00Z`,
    endAt: `${end.toISOString().slice(0, 10)}T00:00:00Z`,
  };
}

export function createRelayConsoleOperations(
  options: CreateRelayConsoleOperationsOptions,
): RelayConsoleOperations {
  const {database, now, nowSeconds} = options;

  function requireProject(projectId: string): ProjectRow {
    const row = database
      .prepare("SELECT * FROM projects WHERE project_id = ?")
      .get(projectId) as ProjectRow | undefined;
    if (!row) throw new RelayError(`unknown project: ${projectId}`, {code: "project_not_found"});
    return row;
  }

  function taskRecords(rows: readonly TaskRow[]): ConsoleTask[] {
    if (rows.length === 0) return [];
    const projectId = rows[0]!.project_id;
    if (rows.some((row) => row.project_id !== projectId)) {
      throw new RelayError("task rows must belong to one project", {code: "project_mismatch"});
    }
    const ownerIds = new Set(
      rows.map((row) => row.owner_agent_id).filter((value): value is string => Boolean(value)),
    );
    const owners = new Map<string, ConsoleTask["owner"]>();
    if (ownerIds.size > 0) {
      const ownerRows = database
        .prepare(
          `SELECT agent_id, handle, contact_code, runtime, status, heartbeat_at
           FROM agents WHERE project_id = ?`,
        )
        .all(projectId) as Array<
        Pick<AgentRow, "agent_id" | "handle" | "contact_code" | "runtime" | "status" | "heartbeat_at">
      >;
      for (const owner of ownerRows) {
        if (!ownerIds.has(owner.agent_id)) continue;
        owners.set(owner.agent_id, {...owner, ...relayPresence(owner.status, owner.heartbeat_at, now)});
      }
    }
    const taskIds = new Set(rows.map((row) => row.task_id));
    const dependencies = new Map(rows.map((row) => [row.task_id, [] as string[]]));
    const dependencyRows = database
      .prepare(
        `SELECT task_id, blocked_by_task_id FROM task_dependencies
         WHERE project_id = ? ORDER BY task_id, blocked_by_task_id`,
      )
      .all(projectId) as Array<{task_id: string; blocked_by_task_id: string}>;
    for (const dependency of dependencyRows) {
      if (taskIds.has(dependency.task_id)) {
        dependencies.get(dependency.task_id)?.push(dependency.blocked_by_task_id);
      }
    }
    return rows.map((row) => ({
      ...row,
      owner: row.owner_agent_id ? (owners.get(row.owner_agent_id) ?? null) : null,
      blocked_by: dependencies.get(row.task_id) ?? [],
    }));
  }

  function agentRowsToRecords(projectId: string, rows: readonly AgentRow[]): ConsoleAgent[] {
    const taskIds = new Set(
      rows.map((row) => row.task_id).filter((value): value is string => Boolean(value)),
    );
    const tasks = new Map<string, ConsoleTask>();
    if (taskIds.size > 0) {
      const taskRows = database
        .prepare("SELECT * FROM tasks WHERE project_id = ?")
        .all(projectId) as TaskRow[];
      for (const task of taskRecords(taskRows.filter((row) => taskIds.has(row.task_id)))) {
        tasks.set(task.task_id, task);
      }
    }
    const activeLeaseCounts = new Map<string, number>();
    const leaseCounts = database
      .prepare(
        `SELECT holder_agent_id, COUNT(*) AS count FROM leases
         WHERE project_id = ? AND state = 'active' AND expires_at > ?
         GROUP BY holder_agent_id`,
      )
      .all(projectId, nowSeconds()) as Array<{holder_agent_id: string | null; count: number}>;
    for (const row of leaseCounts) {
      if (row.holder_agent_id) activeLeaseCounts.set(row.holder_agent_id, Number(row.count));
    }
    const messageCounts = new Map<string, number>();
    const sentCounts = database
      .prepare(
        `SELECT sender_agent_id, COUNT(*) AS count FROM messages
         WHERE project_id = ? GROUP BY sender_agent_id`,
      )
      .all(projectId) as Array<{sender_agent_id: string | null; count: number}>;
    for (const row of sentCounts) {
      if (row.sender_agent_id) messageCounts.set(row.sender_agent_id, Number(row.count));
    }
    return rows.map((row) => ({
      ...row,
      ...relayPresence(row.status, row.heartbeat_at, now),
      current_task: row.task_id ? (tasks.get(row.task_id) ?? null) : null,
      active_lease_count: activeLeaseCounts.get(row.agent_id) ?? 0,
      message_count: messageCounts.get(row.agent_id) ?? 0,
    }));
  }

  function messageRecord(row: MessageRow): ConsoleMessage {
    return {
      message_id: row.message_id,
      project_id: row.project_id,
      thread_id: row.thread_id,
      sender_agent_id: row.sender_agent_id,
      recipient_agent_id: row.recipient_agent_id,
      sender_handle: row.sender_handle,
      recipient_handle: row.recipient_handle,
      sender_runtime: row.sender_runtime,
      message_type: row.message_type,
      audience_policy: row.audience_policy,
      body: row.body,
      acked_at: row.acked_at,
      created_at: row.created_at,
      acked_count: Number(row.acked_count),
      audience_count: Number(row.audience_count),
    };
  }

  function leaseRecord(row: LeaseRow): ConsoleLease {
    return {
      lease_id: row.lease_id,
      project_id: row.project_id,
      resource_id: row.resource_id,
      canonical_resource_id: row.canonical_resource_id,
      mode: row.mode,
      holder_agent_id: row.holder_agent_id,
      holder_handle: row.holder_handle,
      holder_runtime: row.holder_runtime,
      reason: row.reason,
      state: row.state,
      effective_state:
        row.state === "active" && row.expires_at <= nowSeconds() ? "expired" : row.state,
      fencing_epoch: Number(row.fencing_epoch),
      acquired_at: row.acquired_at,
      expires_at: Number(row.expires_at),
      released_at: row.released_at,
    };
  }

  function activityRecord(row: AuditRow): ConsoleActivityEvent {
    return {
      event_id: Number(row.event_id),
      project_id: row.project_id,
      event_type: row.event_type,
      actor_agent_id: row.actor_agent_id,
      ...(Object.hasOwn(row, "actor_handle") ? {actor_handle: row.actor_handle ?? null} : {}),
      ...(Object.hasOwn(row, "actor_runtime") ? {actor_runtime: row.actor_runtime ?? null} : {}),
      resource_id: row.resource_id,
      payload: parseAuditPayload(row.payload),
      created_at: row.created_at,
    };
  }

  function consoleMessagesInternal(
    projectId: string,
    input: {
      limit: number;
      audience: RelayConsoleMessageAudience;
      beforeSequence?: number | null;
      query?: string;
      agentId?: string | null;
      includeSequence?: boolean;
    },
  ): Array<{record: ConsoleMessage; sequence: number}> {
    if (!(["all", "broadcast", "direct"] as const).includes(input.audience)) {
      throw new RelayError(`invalid message audience: ${input.audience}`, {
        code: "invalid_message_audience",
      });
    }
    const conditions = ["messages.project_id = ?"];
    const parameters: unknown[] = [projectId];
    if (input.audience === "broadcast") conditions.push("messages.recipient_agent_id IS NULL");
    if (input.audience === "direct") conditions.push("messages.recipient_agent_id IS NOT NULL");
    if (input.agentId) {
      conditions.push("messages.recipient_agent_id IS NOT NULL");
      conditions.push("(messages.sender_agent_id = ? OR messages.recipient_agent_id = ?)");
      parameters.push(input.agentId, input.agentId);
    }
    if (input.beforeSequence !== null && input.beforeSequence !== undefined) {
      conditions.push("messages.rowid < ?");
      parameters.push(input.beforeSequence);
    }
    const query = normalizedSearch(input.query);
    if (query) {
      const pattern = `%${query}%`;
      conditions.push(
        `(LOWER(COALESCE(messages.body, '')) LIKE ?
          OR LOWER(COALESCE(messages.message_type, '')) LIKE ?
          OR EXISTS (
            SELECT 1 FROM agents AS search_sender
            WHERE search_sender.project_id = messages.project_id
              AND search_sender.agent_id = messages.sender_agent_id
              AND LOWER(COALESCE(search_sender.handle, '')) LIKE ?
          ))`,
      );
      parameters.push(pattern, pattern, pattern);
    }
    parameters.push(effectiveLimit(input.limit, 80, 200));
    const rows = database
      .prepare(
        `WITH selected_messages AS (
           SELECT rowid AS console_rowid, * FROM messages
           WHERE ${conditions.join(" AND ")}
           ORDER BY rowid DESC LIMIT ?
         )
         SELECT selected_messages.*,
                sender.handle AS sender_handle,
                sender.runtime AS sender_runtime,
                recipient.handle AS recipient_handle,
                (SELECT COUNT(*) FROM message_receipts
                 WHERE message_id = selected_messages.message_id) AS acked_count,
                (SELECT COUNT(*) FROM message_audience
                 WHERE message_id = selected_messages.message_id) AS audience_count
         FROM selected_messages
         LEFT JOIN agents AS sender
           ON sender.project_id = selected_messages.project_id
          AND sender.agent_id = selected_messages.sender_agent_id
         LEFT JOIN agents AS recipient
           ON recipient.project_id = selected_messages.project_id
          AND recipient.agent_id = selected_messages.recipient_agent_id
         ORDER BY selected_messages.console_rowid DESC`,
      )
      .all(...parameters) as MessageRow[];
    return rows.map((row) => ({record: messageRecord(row), sequence: Number(row.console_rowid)}));
  }

  function consoleMessages(
    projectId: string,
    limit = 80,
    audience: RelayConsoleMessageAudience = "all",
  ): ConsoleMessage[] {
    requireProject(projectId);
    return consoleMessagesInternal(projectId, {limit, audience}).map((item) => item.record);
  }

  function consoleMessagesPage(
    projectId: string,
    audience: RelayConsoleMessageAudience,
    listOptions: RelayConsoleListOptions & {agentId?: string | null} = {},
  ): ConsoleMessagesPage {
    const project = projectSummary(requireProject(projectId));
    const limit = effectiveLimit(listOptions.limit, 50, 100);
    const cursorKind = `messages:${audience}:${listOptions.agentId ?? "project"}`;
    const position = decodeConsoleCursor(listOptions.cursor, cursorKind);
    const beforeSequence = position["before_sequence"];
    if (
      beforeSequence !== undefined &&
      (!Number.isSafeInteger(beforeSequence) || Number(beforeSequence) <= 0)
    ) {
      throw new RelayError("invalid Console message cursor", {code: "invalid_cursor"});
    }
    const rows = consoleMessagesInternal(projectId, {
      limit: limit + 1,
      audience,
      beforeSequence: beforeSequence === undefined ? null : Number(beforeSequence),
      ...(listOptions.query === undefined ? {} : {query: listOptions.query}),
      ...(listOptions.agentId === undefined ? {} : {agentId: listOptions.agentId}),
      includeSequence: true,
    });
    const hasMore = rows.length > limit;
    const selected = rows.slice(0, limit);
    const broadcasts = selected.map((item) => item.record);
    const nextCursor =
      hasMore && selected.length > 0
        ? encodeConsoleCursor(cursorKind, {before_sequence: selected.at(-1)!.sequence})
        : null;
    return {project, broadcasts, page: pageMeta(broadcasts, limit, nextCursor)};
  }

  function recentBroadcasts(limit = 12): ConsoleWorkspaceBroadcast[] {
    const rows = database
      .prepare(
        `WITH selected_messages AS (
           SELECT rowid AS console_rowid, * FROM messages
           WHERE recipient_agent_id IS NULL
           ORDER BY rowid DESC LIMIT ?
         )
         SELECT selected_messages.*,
                sender.handle AS sender_handle,
                sender.runtime AS sender_runtime,
                NULL AS recipient_handle,
                projects.display_name AS project_display_name,
                (SELECT COUNT(*) FROM message_receipts
                 WHERE message_id = selected_messages.message_id) AS acked_count,
                (SELECT COUNT(*) FROM message_audience
                 WHERE message_id = selected_messages.message_id) AS audience_count
         FROM selected_messages
         LEFT JOIN agents AS sender
           ON sender.project_id = selected_messages.project_id
          AND sender.agent_id = selected_messages.sender_agent_id
         LEFT JOIN projects ON projects.project_id = selected_messages.project_id
         ORDER BY selected_messages.console_rowid DESC`,
      )
      .all(effectiveLimit(limit, 12, 100)) as WorkspaceBroadcastRow[];
    return rows.map((row) => ({
      ...messageRecord(row),
      project_display_name: row.project_display_name,
    }));
  }

  function consoleLeasesInternal(
    projectId: string,
    input: {
      limit: number;
      offset?: number;
      filter?: RelayConsoleLeaseFilter;
      query?: string;
      holderAgentId?: string | null;
    },
  ): ConsoleLease[] {
    const filter = input.filter ?? "all";
    if (!(["all", "active"] as const).includes(filter)) {
      throw new RelayError(`invalid Lease filter: ${filter}`, {code: "invalid_console_filter"});
    }
    const timestamp = nowSeconds();
    const conditions = ["leases.project_id = ?"];
    const parameters: unknown[] = [projectId];
    if (filter === "active") {
      conditions.push("leases.state = 'active' AND leases.expires_at > ?");
      parameters.push(timestamp);
    }
    if (input.holderAgentId) {
      conditions.push("leases.holder_agent_id = ?");
      parameters.push(input.holderAgentId);
    }
    const query = normalizedSearch(input.query);
    if (query) {
      conditions.push(
        `LOWER(COALESCE(leases.resource_id, '') || ' ' ||
               COALESCE(leases.canonical_resource_id, '') || ' ' ||
               COALESCE(leases.mode, '') || ' ' || COALESCE(leases.reason, '') || ' ' ||
               COALESCE(agents.handle, '')) LIKE ?`,
      );
      parameters.push(`%${query}%`);
    }
    parameters.push(timestamp, effectiveLimit(input.limit, 100, 500), Math.max(0, input.offset ?? 0));
    const rows = database
      .prepare(
        `SELECT leases.*, agents.handle AS holder_handle, agents.runtime AS holder_runtime
         FROM leases
         LEFT JOIN agents
           ON agents.project_id = leases.project_id
          AND agents.agent_id = leases.holder_agent_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY CASE WHEN leases.state = 'active' AND leases.expires_at > ? THEN 0 ELSE 1 END,
                  leases.acquired_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...parameters) as LeaseRow[];
    return rows.map(leaseRecord);
  }

  function consoleLeases(projectId: string, limit = 100): ConsoleLease[] {
    requireProject(projectId);
    return consoleLeasesInternal(projectId, {limit});
  }

  function consoleLeasesPage(
    projectId: string,
    listOptions: RelayConsoleListOptions = {},
  ): ConsoleLeasesPage {
    const project = projectSummary(requireProject(projectId));
    const filter = (listOptions.filter ?? "all") as RelayConsoleLeaseFilter;
    if (!(["all", "active"] as const).includes(filter)) {
      throw new RelayError(`invalid Lease filter: ${filter}`, {code: "invalid_console_filter"});
    }
    const limit = effectiveLimit(listOptions.limit, 50, 100);
    const position = decodeConsoleCursor(listOptions.cursor, `leases:${filter}`);
    const offset = position["offset"] ?? 0;
    if (!Number.isSafeInteger(offset) || Number(offset) < 0) {
      throw new RelayError("invalid Console Lease cursor", {code: "invalid_cursor"});
    }
    const rows = consoleLeasesInternal(projectId, {
      limit: limit + 1,
      offset: Number(offset),
      filter,
      ...(listOptions.query === undefined ? {} : {query: listOptions.query}),
    });
    const hasMore = rows.length > limit;
    const leases = rows.slice(0, limit);
    const nextCursor = hasMore
      ? encodeConsoleCursor(`leases:${filter}`, {offset: Number(offset) + limit})
      : null;
    return {project, leases, page: pageMeta(leases, limit, nextCursor)};
  }

  function consoleActivity(
    projectId: string,
    limit = 80,
    afterEventId: number | null = null,
  ): ConsoleActivityEvent[] {
    requireProject(projectId);
    const comparator = afterEventId === null ? "<=" : ">";
    const anchor = afterEventId === null ? Number.MAX_SAFE_INTEGER : afterEventId;
    const order = afterEventId === null ? "DESC" : "ASC";
    const rows = database
      .prepare(
        `SELECT audit_events.*, agents.handle AS actor_handle, agents.runtime AS actor_runtime
         FROM audit_events
         LEFT JOIN agents
           ON agents.project_id = audit_events.project_id
          AND agents.agent_id = audit_events.actor_agent_id
         WHERE audit_events.project_id = ? AND audit_events.event_id ${comparator} ?
         ORDER BY audit_events.event_id ${order}
         LIMIT ?`,
      )
      .all(projectId, anchor, effectiveLimit(limit, 80, 500)) as AuditRow[];
    return rows.map(activityRecord);
  }

  function consoleEventsAfter(
    projectId: string | null,
    afterEventId: number,
    limit = 100,
  ): ConsoleActivityEvent[] {
    const conditions = ["audit_events.event_id > ?"];
    const parameters: unknown[] = [afterEventId];
    if (projectId) {
      conditions.push("audit_events.project_id = ?");
      parameters.push(projectId);
    }
    parameters.push(effectiveLimit(limit, 100, 500));
    const rows = database
      .prepare(
        `SELECT audit_events.*, agents.handle AS actor_handle, agents.runtime AS actor_runtime
         FROM audit_events
         LEFT JOIN agents
           ON agents.project_id = audit_events.project_id
          AND agents.agent_id = audit_events.actor_agent_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY audit_events.event_id ASC LIMIT ?`,
      )
      .all(...parameters) as AuditRow[];
    return rows.map(activityRecord);
  }

  function activityCalendar(projectId: string | null = null, days = 7): ConsoleActivityCalendarDay[] {
    const window = effectiveLimit(days, 7, 31);
    const today = new Date(`${now().toISOString().slice(0, 10)}T00:00:00Z`);
    const start = new Date(today.getTime() - (window - 1) * 86_400_000);
    const end = new Date(today.getTime() + 86_400_000);
    const conditions = ["created_at >= ?", "created_at < ?"];
    const parameters: unknown[] = [
      `${start.toISOString().slice(0, 10)}T00:00:00Z`,
      `${end.toISOString().slice(0, 10)}T00:00:00Z`,
    ];
    if (projectId) {
      conditions.push("project_id = ?");
      parameters.push(projectId);
    }
    const rows = database
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, event_type, COUNT(*) AS count
         FROM audit_events WHERE ${conditions.join(" AND ")}
         GROUP BY day, event_type`,
      )
      .all(...parameters) as Array<{day: string; event_type: string; count: number}>;
    const buckets = new Map<
      string,
      {tasks: number; messages: number; leases: number; agents: number; other: number}
    >();
    for (const row of rows) {
      const bucket = buckets.get(row.day) ?? {tasks: 0, messages: 0, leases: 0, agents: 0, other: 0};
      bucket[activityCategory(row.event_type)] += Number(row.count);
      buckets.set(row.day, bucket);
    }
    return Array.from({length: window}, (_, offset) => {
      const day = new Date(start.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
      const bucket = buckets.get(day) ?? {tasks: 0, messages: 0, leases: 0, agents: 0, other: 0};
      return {
        date: day,
        total: bucket.tasks + bucket.messages + bucket.leases + bucket.agents + bucket.other,
        ...bucket,
      };
    });
  }

  function consoleDayActivity(
    date: string,
    dayOptions: RelayConsoleDayOptions = {},
  ): ConsoleDayActivity {
    const {normalized, startAt, endAt} = utcDayBounds(date);
    if (dayOptions.projectId) requireProject(dayOptions.projectId);
    const conditions = ["audit_events.created_at >= ?", "audit_events.created_at < ?"];
    const parameters: unknown[] = [startAt, endAt];
    if (dayOptions.projectId) {
      conditions.push("audit_events.project_id = ?");
      parameters.push(dayOptions.projectId);
    }
    const pageConditions = [...conditions];
    const pageParameters = [...parameters];
    if (dayOptions.beforeEventId !== null && dayOptions.beforeEventId !== undefined) {
      if (!Number.isSafeInteger(dayOptions.beforeEventId) || dayOptions.beforeEventId <= 0) {
        throw new RelayError("invalid event cursor", {code: "invalid_cursor"});
      }
      pageConditions.push("audit_events.event_id < ?");
      pageParameters.push(dayOptions.beforeEventId);
    }
    const limit = effectiveLimit(dayOptions.limit, 200, 500);
    const totals = {total: 0, tasks: 0, messages: 0, leases: 0, agents: 0, other: 0};
    const countRows = database
      .prepare(
        `SELECT event_type, COUNT(*) AS count FROM audit_events
         WHERE ${conditions.join(" AND ")} GROUP BY event_type`,
      )
      .all(...parameters) as Array<{event_type: string; count: number}>;
    for (const row of countRows) {
      const count = Number(row.count);
      totals.total += count;
      totals[activityCategory(row.event_type)] += count;
    }
    pageParameters.push(limit + 1);
    const rows = database
      .prepare(
        `SELECT audit_events.*, agents.handle AS actor_handle, agents.runtime AS actor_runtime,
                projects.display_name AS project_display_name
         FROM audit_events
         LEFT JOIN agents
           ON agents.project_id = audit_events.project_id
          AND agents.agent_id = audit_events.actor_agent_id
         LEFT JOIN projects ON projects.project_id = audit_events.project_id
         WHERE ${pageConditions.join(" AND ")}
         ORDER BY audit_events.event_id DESC LIMIT ?`,
      )
      .all(...pageParameters) as DayAuditRow[];
    const hasMore = rows.length > limit;
    const events = rows.slice(0, limit).map((row) => ({
      ...activityRecord(row),
      project_display_name: row.project_display_name,
    }));
    return {
      date: normalized,
      project_id: dayOptions.projectId ?? null,
      totals,
      events,
      page: {
        ...pageMeta(events, limit, hasMore && events.length > 0 ? String(events.at(-1)!.event_id) : null),
        window_complete: !hasMore,
      },
    };
  }

  function consoleAgents(projectId: string): ConsoleAgent[] {
    requireProject(projectId);
    const rows = database
      .prepare("SELECT * FROM agents WHERE project_id = ? ORDER BY heartbeat_at DESC")
      .all(projectId) as AgentRow[];
    return agentRowsToRecords(projectId, rows);
  }

  function consoleAgentsPage(
    projectId: string,
    listOptions: RelayConsoleListOptions = {},
  ): ConsoleAgentsPage {
    const project = projectSummary(requireProject(projectId));
    const filter = (listOptions.filter ?? "active") as RelayConsoleAgentFilter;
    if (!(["active", "all", "online", "idle", "offline"] as const).includes(filter)) {
      throw new RelayError(`invalid Agent presence filter: ${filter}`, {
        code: "invalid_console_filter",
      });
    }
    const limit = effectiveLimit(listOptions.limit, 50, 100);
    const conditions = ["a.project_id = ?"];
    const parameters: unknown[] = [projectId];
    const recentCutoff = utcTimestamp(() => new Date(now().getTime() - 2 * 60 * 1_000));
    const activeCutoff = utcTimestamp(() => new Date(now().getTime() - 30 * 60 * 1_000));
    if (filter === "active") {
      conditions.push("a.status != 'offline' AND a.heartbeat_at >= ?");
      parameters.push(activeCutoff);
    } else if (filter === "online") {
      conditions.push("a.status NOT IN ('offline', 'idle') AND a.heartbeat_at >= ?");
      parameters.push(recentCutoff);
    } else if (filter === "idle") {
      conditions.push(
        "a.status != 'offline' AND a.heartbeat_at >= ? AND (a.status = 'idle' OR a.heartbeat_at < ?)",
      );
      parameters.push(activeCutoff, recentCutoff);
    } else if (filter === "offline") {
      conditions.push("(a.status = 'offline' OR a.heartbeat_at < ?)");
      parameters.push(activeCutoff);
    }
    const query = normalizedSearch(listOptions.query);
    if (query) {
      conditions.push(
        `LOWER(COALESCE(a.agent_id, '') || ' ' || COALESCE(a.handle, '') || ' ' ||
               COALESCE(a.name, '') || ' ' || COALESCE(a.runtime, '') || ' ' ||
               COALESCE(a.workspace, '') || ' ' || COALESCE(t.title, '') || ' ' ||
               COALESCE(t.current_step, '')) LIKE ?`,
      );
      parameters.push(`%${query}%`);
    }
    const position = decodeConsoleCursor(listOptions.cursor, "agents");
    if (Object.keys(position).length > 0) {
      const heartbeatAt = position["heartbeat_at"];
      const agentId = position["agent_id"];
      if (
        typeof heartbeatAt !== "string" ||
        !heartbeatAt ||
        typeof agentId !== "string" ||
        !agentId
      ) {
        throw new RelayError("invalid Console Agent cursor", {code: "invalid_cursor"});
      }
      conditions.push("(a.heartbeat_at < ? OR (a.heartbeat_at = ? AND a.agent_id > ?))");
      parameters.push(heartbeatAt, heartbeatAt, agentId);
    }
    parameters.push(limit + 1);
    const rows = database
      .prepare(
        `SELECT a.* FROM agents AS a
         LEFT JOIN tasks AS t ON t.project_id = a.project_id AND t.task_id = a.task_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY a.heartbeat_at DESC, a.agent_id ASC LIMIT ?`,
      )
      .all(...parameters) as AgentRow[];
    const hasMore = rows.length > limit;
    const selected = rows.slice(0, limit);
    const agents = agentRowsToRecords(projectId, selected);
    const last = selected.at(-1);
    const nextCursor =
      hasMore && last
        ? encodeConsoleCursor("agents", {heartbeat_at: last.heartbeat_at, agent_id: last.agent_id})
        : null;
    return {project, agents, page: pageMeta(agents, limit, nextCursor)};
  }

  function consoleTasks(projectId: string, limit = 200): ConsoleTask[] {
    requireProject(projectId);
    const rows = database
      .prepare(
        `SELECT * FROM tasks WHERE project_id = ?
         ORDER BY CASE WHEN status IN ('completed', 'cancelled', 'failed') THEN 1 ELSE 0 END,
                  updated_at DESC LIMIT ?`,
      )
      .all(projectId, effectiveLimit(limit, 200, 500)) as TaskRow[];
    return taskRecords(rows);
  }

  function consoleTasksPage(
    projectId: string,
    listOptions: RelayConsoleListOptions = {},
  ): ConsoleTasksPage {
    const project = projectSummary(requireProject(projectId));
    const filter = (listOptions.filter ?? "all") as RelayConsoleTaskFilter;
    if (!(["all", "active", "blocked"] as const).includes(filter)) {
      throw new RelayError(`invalid Task filter: ${filter}`, {code: "invalid_console_filter"});
    }
    const limit = effectiveLimit(listOptions.limit, 50, 100);
    const position = decodeConsoleCursor(listOptions.cursor, `tasks:${filter}`);
    const offset = position["offset"] ?? 0;
    if (!Number.isSafeInteger(offset) || Number(offset) < 0) {
      throw new RelayError("invalid Console Task cursor", {code: "invalid_cursor"});
    }
    const conditions = ["project_id = ?"];
    const parameters: unknown[] = [projectId];
    if (filter === "active") conditions.push("status NOT IN ('completed', 'cancelled', 'failed')");
    if (filter === "blocked") conditions.push("status IN ('blocked', 'needs_human')");
    const query = normalizedSearch(listOptions.query);
    if (query) {
      conditions.push(
        `LOWER(COALESCE(title, '') || ' ' || COALESCE(summary, '') || ' ' ||
               COALESCE(status, '') || ' ' || COALESCE(current_step, '')) LIKE ?`,
      );
      parameters.push(`%${query}%`);
    }
    parameters.push(limit + 1, Number(offset));
    const rows = database
      .prepare(
        `SELECT * FROM tasks WHERE ${conditions.join(" AND ")}
         ORDER BY CASE WHEN status IN ('completed', 'cancelled', 'failed') THEN 1 ELSE 0 END,
                  updated_at DESC, task_id ASC LIMIT ? OFFSET ?`,
      )
      .all(...parameters) as TaskRow[];
    const hasMore = rows.length > limit;
    const tasks = taskRecords(rows.slice(0, limit));
    const nextCursor = hasMore
      ? encodeConsoleCursor(`tasks:${filter}`, {offset: Number(offset) + limit})
      : null;
    return {project, tasks, page: pageMeta(tasks, limit, nextCursor)};
  }

  function projectSummary(row: ProjectRow): ConsoleProjectSummary {
    const agents = (
      database.prepare("SELECT status, heartbeat_at FROM agents WHERE project_id = ?").all(row.project_id) as Array<
        Pick<AgentRow, "status" | "heartbeat_at">
      >
    ).map((agent) => ({...agent, ...relayPresence(agent.status, agent.heartbeat_at, now)}));
    const taskRows = database
      .prepare("SELECT status, COUNT(*) AS count FROM tasks WHERE project_id = ? GROUP BY status")
      .all(row.project_id) as Array<{status: string; count: number}>;
    const taskCounts = new Map(taskRows.map((task) => [task.status, Number(task.count)]));
    let activeTaskCount = 0;
    let taskCount = 0;
    for (const [status, count] of taskCounts) {
      taskCount += count;
      if (!TERMINAL_TASK_STATUSES.has(status)) activeTaskCount += count;
    }
    return {
      ...row,
      agent_count: agents.length,
      active_agent_count: agents.filter((agent) => agent.active).length,
      online_agent_count: agents.filter((agent) => agent.presence === "online").length,
      idle_agent_count: agents.filter((agent) => agent.presence === "idle").length,
      busy_agent_count: agents.filter((agent) => agent.status === "busy").length,
      task_count: taskCount,
      active_task_count: activeTaskCount,
      blocked_task_count: (taskCounts.get("blocked") ?? 0) + (taskCounts.get("needs_human") ?? 0),
      active_lease_count: Number(
        database
          .prepare(
            "SELECT COUNT(*) FROM leases WHERE project_id = ? AND state = 'active' AND expires_at > ?",
          )
          .pluck()
          .get(row.project_id, nowSeconds()),
      ),
      message_count: Number(
        database.prepare("SELECT COUNT(*) FROM messages WHERE project_id = ?").pluck().get(row.project_id),
      ),
      broadcast_count: Number(
        database
          .prepare("SELECT COUNT(*) FROM messages WHERE project_id = ? AND recipient_agent_id IS NULL")
          .pluck()
          .get(row.project_id),
      ),
      direct_message_count: Number(
        database
          .prepare("SELECT COUNT(*) FROM messages WHERE project_id = ? AND recipient_agent_id IS NOT NULL")
          .pluck()
          .get(row.project_id),
      ),
    };
  }

  function consoleProjects(): ConsoleProjectSummary[] {
    const rows = database
      .prepare("SELECT * FROM projects ORDER BY project_id COLLATE NOCASE, project_id")
      .all() as ProjectRow[];
    return rows.map(projectSummary);
  }

  function consoleProjectSummary(projectId: string): ConsoleProjectSummary {
    return projectSummary(requireProject(projectId));
  }

  function consoleProjectOverview(projectId: string): ConsoleProjectOverviewDetail {
    const project = projectSummary(requireProject(projectId));
    return {
      project,
      agents: consoleAgentsPage(projectId, {limit: 4, filter: "active"}).agents,
      tasks: consoleTasksPage(projectId, {limit: 5, filter: "active"}).tasks,
      broadcasts: consoleMessagesPage(projectId, "broadcast", {limit: 3}).broadcasts,
      activity: consoleActivity(projectId, 30),
      activity_calendar: activityCalendar(projectId),
    };
  }

  function consoleAgentDetail(
    projectId: string,
    agentId: string,
    listOptions: RelayConsoleListOptions = {},
  ): ConsoleAgentDetail {
    requireProject(projectId);
    const row = database
      .prepare("SELECT * FROM agents WHERE project_id = ? AND agent_id = ?")
      .get(projectId, agentId) as AgentRow | undefined;
    if (!row) throw new RelayError(`unknown agent: ${agentId}`, {code: "agent_not_found"});
    const directPage = consoleMessagesPage(projectId, "direct", {
      limit: effectiveLimit(listOptions.limit, 20, 100),
      ...(listOptions.cursor === undefined ? {} : {cursor: listOptions.cursor}),
      agentId,
    });
    return {
      agent: agentRowsToRecords(projectId, [row])[0]!,
      direct_messages: {items: directPage.broadcasts, page: directPage.page},
      leases: consoleLeasesInternal(projectId, {
        limit: 100,
        filter: "active",
        holderAgentId: agentId,
      }),
    };
  }

  function consoleOverview(workspace: ConsoleWorkspace): ConsoleOverview {
    const projects = consoleProjects();
    const latestEventId = Number(
      database.prepare("SELECT COALESCE(MAX(event_id), 0) FROM audit_events").pluck().get(),
    );
    return {
      workspace,
      projects,
      totals: {
        projects: projects.length,
        agents: projects.reduce((total, project) => total + project.agent_count, 0),
        registered_agents: projects.reduce((total, project) => total + project.agent_count, 0),
        active_agents: projects.reduce((total, project) => total + project.active_agent_count, 0),
        online_agents: projects.reduce((total, project) => total + project.online_agent_count, 0),
        idle_agents: projects.reduce((total, project) => total + project.idle_agent_count, 0),
        active_tasks: projects.reduce((total, project) => total + project.active_task_count, 0),
        blocked_tasks: projects.reduce((total, project) => total + project.blocked_task_count, 0),
        active_leases: projects.reduce((total, project) => total + project.active_lease_count, 0),
        broadcasts: projects.reduce((total, project) => total + project.broadcast_count, 0),
        direct_messages: projects.reduce((total, project) => total + project.direct_message_count, 0),
      },
      recent_broadcasts: recentBroadcasts(),
      activity_calendar: activityCalendar(),
      latest_event_id: latestEventId,
    };
  }

  function consoleVillage(workspace: ConsoleWorkspace): ConsoleVillageSnapshot {
    const projects = (
      database
        .prepare("SELECT * FROM projects ORDER BY project_id COLLATE NOCASE, project_id")
        .all() as ProjectRow[]
    ).map((row) => {
      const project = projectSummary(row);
      const agentPage = consoleAgentsPage(row.project_id, {
        limit: CONSOLE_VILLAGE_AGENT_LIMIT,
        filter: "active",
      });
      return {
        project,
        agents: agentPage.agents,
        recent_messages: consoleMessages(row.project_id, CONSOLE_VILLAGE_MESSAGE_LIMIT),
        has_more_agents: agentPage.page.has_more,
      };
    });
    return {
      workspace,
      projects,
      agent_limit_per_project: CONSOLE_VILLAGE_AGENT_LIMIT,
      generated_at: utcTimestamp(now),
    };
  }

  function consoleDirectory(workspace: ConsoleWorkspace): ConsoleDirectorySnapshot {
    const summaries = new Map(consoleProjects().map((project) => [project.project_id, project]));
    const projectNames = new Map(
      [...summaries].map(([projectId, summary]) => [projectId, summary.display_name || projectId]),
    );
    const activeLeaseCounts = new Map<string, number>();
    const leaseRows = database
      .prepare(
        `SELECT project_id, holder_agent_id, COUNT(*) AS count FROM leases
         WHERE state = 'active' AND expires_at > ? GROUP BY project_id, holder_agent_id`,
      )
      .all(nowSeconds()) as Array<{project_id: string; holder_agent_id: string | null; count: number}>;
    for (const row of leaseRows) {
      if (row.holder_agent_id) {
        activeLeaseCounts.set(`${row.project_id}\u0000${row.holder_agent_id}`, Number(row.count));
      }
    }
    const messageCounts = new Map<string, number>();
    const messageRows = database
      .prepare(
        `SELECT project_id, sender_agent_id, COUNT(*) AS count FROM messages
         GROUP BY project_id, sender_agent_id`,
      )
      .all() as Array<{project_id: string; sender_agent_id: string | null; count: number}>;
    for (const row of messageRows) {
      if (row.sender_agent_id) {
        messageCounts.set(`${row.project_id}\u0000${row.sender_agent_id}`, Number(row.count));
      }
    }

    interface MutableUser {
      user_slug: string | null;
      user_name: string | null;
      agent_count: number;
      active_agent_count: number;
      online_agent_count: number;
      runtimes: Set<string>;
      projects: Map<string, ConsoleDirectoryProject>;
      last_seen_at: string;
      last_seen_seconds: number;
    }

    const users = new Map<string, MutableUser>();
    const agents: ConsoleDirectoryAgent[] = [];
    const projectUserNames = new Map<string, Map<string, string | null>>();
    let activeAgentCount = 0;
    const rows = database.prepare("SELECT * FROM agents ORDER BY heartbeat_at DESC").all() as AgentRow[];
    for (const row of rows) {
      const presence = relayPresence(row.status, row.heartbeat_at, now);
      const projectDisplayName = projectNames.get(row.project_id) ?? row.project_id;
      const agent: ConsoleDirectoryAgent = {
        ...row,
        ...presence,
        current_task: null,
        active_lease_count: activeLeaseCounts.get(`${row.project_id}\u0000${row.agent_id}`) ?? 0,
        message_count: messageCounts.get(`${row.project_id}\u0000${row.agent_id}`) ?? 0,
        project_display_name: projectDisplayName,
      };
      agents.push(agent);
      if (presence.active) activeAgentCount += 1;
      const slugKey = row.user_slug ?? "";
      const participantNames = projectUserNames.get(row.project_id) ?? new Map<string, string | null>();
      participantNames.set(slugKey, row.user_slug ? row.user_name : null);
      projectUserNames.set(row.project_id, participantNames);
      const entry = users.get(slugKey) ?? {
        user_slug: row.user_slug,
        user_name: row.user_name,
        agent_count: 0,
        active_agent_count: 0,
        online_agent_count: 0,
        runtimes: new Set<string>(),
        projects: new Map<string, ConsoleDirectoryProject>(),
        last_seen_at: presence.last_seen_at,
        last_seen_seconds: presence.last_seen_seconds,
      };
      entry.agent_count += 1;
      if (presence.active) entry.active_agent_count += 1;
      if (presence.presence === "online") entry.online_agent_count += 1;
      entry.runtimes.add(row.runtime);
      const userProject = entry.projects.get(row.project_id) ?? {
        project_id: row.project_id,
        display_name: projectDisplayName,
        agent_count: 0,
        active_agent_count: 0,
      };
      userProject.agent_count += 1;
      if (presence.active) userProject.active_agent_count += 1;
      entry.projects.set(row.project_id, userProject);
      if (presence.last_seen_seconds < entry.last_seen_seconds) {
        entry.last_seen_seconds = presence.last_seen_seconds;
        entry.last_seen_at = presence.last_seen_at;
      }
      users.set(slugKey, entry);
    }
    const directoryUsers: ConsoleDirectoryUser[] = [...users.values()].map((entry) => {
      const projects = [...entry.projects.values()].toSorted(
        (left, right) =>
          right.active_agent_count - left.active_agent_count ||
          right.agent_count - left.agent_count ||
          left.display_name.localeCompare(right.display_name),
      );
      return {
        user_slug: entry.user_slug,
        user_name: entry.user_name,
        agent_count: entry.agent_count,
        active_agent_count: entry.active_agent_count,
        online_agent_count: entry.online_agent_count,
        project_count: projects.length,
        projects,
        runtimes: [...entry.runtimes].toSorted(),
        last_seen_at: entry.last_seen_at,
        last_seen_seconds: entry.last_seen_seconds,
      };
    });
    directoryUsers.sort(
      (left, right) =>
        Number(left.user_slug === null) - Number(right.user_slug === null) ||
        right.active_agent_count - left.active_agent_count ||
        right.agent_count - left.agent_count ||
        (left.user_name ?? "").localeCompare(right.user_name ?? "", undefined, {sensitivity: "base"}),
    );
    const directoryProjects: ConsoleDirectoryProjectSummary[] = [...summaries.values()].map((summary) => {
      const participantNames = projectUserNames.get(summary.project_id) ?? new Map<string, string | null>();
      return {
        ...summary,
        user_count: [...participantNames.keys()].filter(Boolean).length,
        user_names: [...participantNames]
          .filter(([slug, name]) => Boolean(slug && name))
          .map(([, name]) => name!)
          .toSorted((left, right) => left.localeCompare(right, undefined, {sensitivity: "base"})),
        unattributed_agent_count: agents.filter(
          (agent) => agent.project_id === summary.project_id && !agent.user_slug,
        ).length,
      };
    });
    return {
      workspace,
      users: directoryUsers,
      agents,
      projects: directoryProjects,
      totals: {
        projects: projectNames.size,
        users: directoryUsers.filter((entry) => entry.user_slug !== null).length,
        registered_agents: agents.length,
        active_agents: activeAgentCount,
        unattributed_agents: directoryUsers
          .filter((entry) => entry.user_slug === null)
          .reduce((total, entry) => total + entry.agent_count, 0),
      },
      generated_at: utcTimestamp(now),
    };
  }

  function consoleProject(projectId: string): ConsoleProjectDetail {
    const project = projectSummary(requireProject(projectId));
    return {
      project,
      agents: consoleAgents(projectId),
      tasks: consoleTasks(projectId),
      messages: consoleMessages(projectId, 200),
      broadcasts: consoleMessages(projectId, 200, "broadcast"),
      direct_messages: consoleMessages(projectId, 200, "direct"),
      leases: consoleLeases(projectId),
      activity: consoleActivity(projectId),
    };
  }

  return {
    consoleOverview,
    consoleProjects,
    consoleVillage,
    consoleDirectory,
    consoleDayActivity: (date, dayOptions = {}) =>
      consoleDayActivity(date, {
        ...dayOptions,
        ...(dayOptions.projectId
          ? {projectId: options.resolveProjectId(dayOptions.projectId)}
          : {}),
      }),
    consoleProject: (projectId) => consoleProject(options.resolveProjectId(projectId)),
    consoleProjectSummary: (projectId) =>
      consoleProjectSummary(options.resolveProjectId(projectId)),
    consoleProjectOverview: (projectId) =>
      consoleProjectOverview(options.resolveProjectId(projectId)),
    consoleAgents: (projectId) => consoleAgents(options.resolveProjectId(projectId)),
    consoleAgentsPage: (projectId, listOptions) =>
      consoleAgentsPage(options.resolveProjectId(projectId), listOptions),
    consoleTasks: (projectId, limit) => consoleTasks(options.resolveProjectId(projectId), limit),
    consoleTasksPage: (projectId, listOptions) =>
      consoleTasksPage(options.resolveProjectId(projectId), listOptions),
    consoleMessages: (projectId, limit, audience) =>
      consoleMessages(options.resolveProjectId(projectId), limit, audience),
    consoleMessagesPage: (projectId, audience, listOptions) =>
      consoleMessagesPage(options.resolveProjectId(projectId), audience, listOptions),
    consoleLeases: (projectId, limit) => consoleLeases(options.resolveProjectId(projectId), limit),
    consoleLeasesPage: (projectId, listOptions) =>
      consoleLeasesPage(options.resolveProjectId(projectId), listOptions),
    consoleActivity: (projectId, limit, afterEventId) =>
      consoleActivity(options.resolveProjectId(projectId), limit, afterEventId),
    consoleAgentDetail: (projectId, agentId, listOptions) =>
      consoleAgentDetail(options.resolveProjectId(projectId), agentId, listOptions),
    consoleEventsAfter: (projectId, afterEventId, limit) =>
      consoleEventsAfter(
        projectId === null ? null : options.resolveProjectId(projectId),
        afterEventId,
        limit,
      ),
  };
}
