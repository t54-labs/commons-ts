import Type from "typebox";
import Schema from "typebox/schema";

const NullableString = Type.Union([Type.String(), Type.Null()]);
const NullableInteger = Type.Union([Type.Integer(), Type.Null()]);
const UnknownRecord = Type.Record(Type.String(), Type.Unknown());

export const ConsolePresenceSchema = Type.Union([
  Type.Literal("online"),
  Type.Literal("idle"),
  Type.Literal("offline"),
]);

export const ConsoleWorkspaceSchema = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    relay: Type.String(),
  },
  {additionalProperties: false},
);

export const ConsoleSessionSchema = Type.Object(
  {
    ok: Type.Boolean(),
    role: Type.String(),
  },
  {additionalProperties: false},
);

export const ConsoleLoginRequestSchema = Type.Object(
  {token: Type.String({minLength: 1})},
  {additionalProperties: false},
);

export const ConsoleLoginResultSchema = Type.Object(
  {
    ok: Type.Boolean(),
    role: Type.String(),
    expires_in: Type.Integer({minimum: 1}),
  },
  {additionalProperties: false},
);

export const ConsoleLogoutResultSchema = Type.Object(
  {ok: Type.Boolean()},
  {additionalProperties: false},
);

export const ConsoleProjectSummarySchema = Type.Object(
  {
    project_id: Type.String(),
    display_name: Type.String(),
    description: NullableString,
    created_at: Type.String(),
    updated_at: Type.String(),
    last_activity_at: Type.String(),
    agent_count: Type.Integer({minimum: 0}),
    active_agent_count: Type.Integer({minimum: 0}),
    online_agent_count: Type.Integer({minimum: 0}),
    idle_agent_count: Type.Integer({minimum: 0}),
    busy_agent_count: Type.Integer({minimum: 0}),
    task_count: Type.Integer({minimum: 0}),
    active_task_count: Type.Integer({minimum: 0}),
    blocked_task_count: Type.Integer({minimum: 0}),
    active_lease_count: Type.Integer({minimum: 0}),
    message_count: Type.Integer({minimum: 0}),
    broadcast_count: Type.Integer({minimum: 0}),
    direct_message_count: Type.Integer({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleTaskOwnerSchema = Type.Object(
  {
    agent_id: Type.String(),
    handle: NullableString,
    contact_code: NullableString,
    runtime: Type.String(),
    status: Type.String(),
    heartbeat_at: Type.String(),
    presence: ConsolePresenceSchema,
    active: Type.Boolean(),
    last_seen_at: Type.String(),
    last_seen_seconds: Type.Number({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleTaskSchema = Type.Object(
  {
    task_id: Type.String(),
    project_id: Type.String(),
    title: Type.String(),
    summary: NullableString,
    owner_agent_id: NullableString,
    owner: Type.Union([ConsoleTaskOwnerSchema, Type.Null()]),
    status: Type.String(),
    current_step: NullableString,
    next_step: NullableString,
    blocked_reason: NullableString,
    blocked_by: Type.Array(Type.String()),
    progress_percent: NullableInteger,
    version: Type.Integer({minimum: 0}),
    created_at: Type.String(),
    updated_at: Type.String(),
    completed_at: NullableString,
  },
  {additionalProperties: false},
);

export const ConsoleAgentSchema = Type.Object(
  {
    project_id: Type.String(),
    agent_id: Type.String(),
    handle: NullableString,
    contact_code: NullableString,
    name: NullableString,
    user_name: NullableString,
    user_slug: NullableString,
    runtime: Type.String(),
    host: NullableString,
    workspace: NullableString,
    task_id: NullableString,
    status: Type.String(),
    registered_at: Type.String(),
    heartbeat_at: Type.String(),
    presence: ConsolePresenceSchema,
    active: Type.Boolean(),
    last_seen_at: Type.String(),
    last_seen_seconds: Type.Number({minimum: 0}),
    current_task: Type.Union([ConsoleTaskSchema, Type.Null()]),
    active_lease_count: Type.Integer({minimum: 0}),
    message_count: Type.Integer({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleMessageSchema = Type.Object(
  {
    message_id: Type.String(),
    project_id: Type.String(),
    thread_id: Type.String(),
    sender_agent_id: NullableString,
    recipient_agent_id: NullableString,
    sender_handle: NullableString,
    recipient_handle: Type.Optional(NullableString),
    sender_runtime: NullableString,
    message_type: Type.String(),
    audience_policy: Type.String(),
    body: Type.String(),
    acked_at: NullableString,
    created_at: Type.String(),
    acked_count: Type.Integer({minimum: 0}),
    audience_count: Type.Integer({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleWorkspaceBroadcastSchema = Type.Object(
  {
    ...ConsoleMessageSchema.properties,
    project_display_name: Type.String(),
  },
  {additionalProperties: false},
);

export const ConsoleLeaseSchema = Type.Object(
  {
    lease_id: Type.String(),
    project_id: Type.String(),
    resource_id: Type.String(),
    canonical_resource_id: Type.String(),
    mode: Type.String(),
    holder_agent_id: NullableString,
    holder_handle: NullableString,
    holder_runtime: NullableString,
    reason: NullableString,
    state: Type.String(),
    effective_state: Type.String(),
    fencing_epoch: Type.Integer({minimum: 0}),
    acquired_at: Type.String(),
    expires_at: Type.Number(),
    released_at: NullableString,
  },
  {additionalProperties: false},
);

export const ConsoleActivityEventSchema = Type.Object(
  {
    event_id: Type.Integer({minimum: 1}),
    project_id: NullableString,
    event_type: Type.String(),
    actor_agent_id: NullableString,
    actor_handle: Type.Optional(NullableString),
    actor_runtime: Type.Optional(NullableString),
    resource_id: NullableString,
    payload: UnknownRecord,
    created_at: Type.String(),
  },
  {additionalProperties: false},
);

export const ConsoleDayActivityEventSchema = Type.Object(
  {
    ...ConsoleActivityEventSchema.properties,
    project_display_name: NullableString,
  },
  {additionalProperties: false},
);

export const ConsolePageMetaSchema = Type.Object(
  {
    limit: Type.Integer({minimum: 0}),
    returned_count: Type.Integer({minimum: 0}),
    has_more: Type.Boolean(),
    next_cursor: NullableString,
  },
  {additionalProperties: false},
);

export const ConsoleDayActivitySchema = Type.Object(
  {
    date: Type.String(),
    project_id: NullableString,
    totals: Type.Object(
      {
        total: Type.Integer({minimum: 0}),
        tasks: Type.Integer({minimum: 0}),
        messages: Type.Integer({minimum: 0}),
        leases: Type.Integer({minimum: 0}),
        agents: Type.Integer({minimum: 0}),
        other: Type.Integer({minimum: 0}),
      },
      {additionalProperties: false},
    ),
    events: Type.Array(ConsoleDayActivityEventSchema),
    page: Type.Object(
      {
        ...ConsolePageMetaSchema.properties,
        window_complete: Type.Boolean(),
      },
      {additionalProperties: false},
    ),
  },
  {additionalProperties: false},
);

export const ConsoleActivityCalendarDaySchema = Type.Object(
  {
    date: Type.String(),
    total: Type.Integer({minimum: 0}),
    tasks: Type.Integer({minimum: 0}),
    messages: Type.Integer({minimum: 0}),
    leases: Type.Integer({minimum: 0}),
    agents: Type.Integer({minimum: 0}),
    other: Type.Integer({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleOverviewSchema = Type.Object(
  {
    workspace: ConsoleWorkspaceSchema,
    projects: Type.Array(ConsoleProjectSummarySchema),
    totals: Type.Object(
      {
        projects: Type.Integer({minimum: 0}),
        agents: Type.Integer({minimum: 0}),
        registered_agents: Type.Integer({minimum: 0}),
        active_agents: Type.Integer({minimum: 0}),
        online_agents: Type.Integer({minimum: 0}),
        idle_agents: Type.Integer({minimum: 0}),
        active_tasks: Type.Integer({minimum: 0}),
        blocked_tasks: Type.Integer({minimum: 0}),
        active_leases: Type.Integer({minimum: 0}),
        broadcasts: Type.Integer({minimum: 0}),
        direct_messages: Type.Integer({minimum: 0}),
      },
      {additionalProperties: false},
    ),
    recent_broadcasts: Type.Array(ConsoleWorkspaceBroadcastSchema),
    activity_calendar: Type.Array(ConsoleActivityCalendarDaySchema),
    latest_event_id: Type.Integer({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleVillageProjectSchema = Type.Object(
  {
    project: ConsoleProjectSummarySchema,
    agents: Type.Array(ConsoleAgentSchema),
    recent_messages: Type.Array(ConsoleMessageSchema),
    has_more_agents: Type.Boolean(),
  },
  {additionalProperties: false},
);

export const ConsoleVillageSnapshotSchema = Type.Object(
  {
    workspace: ConsoleWorkspaceSchema,
    projects: Type.Array(ConsoleVillageProjectSchema),
    agent_limit_per_project: Type.Integer({minimum: 0}),
    generated_at: Type.String(),
  },
  {additionalProperties: false},
);

export const ConsoleProjectOverviewDetailSchema = Type.Object(
  {
    project: ConsoleProjectSummarySchema,
    agents: Type.Array(ConsoleAgentSchema),
    tasks: Type.Array(ConsoleTaskSchema),
    broadcasts: Type.Array(ConsoleMessageSchema),
    activity: Type.Array(ConsoleActivityEventSchema),
    activity_calendar: Type.Array(ConsoleActivityCalendarDaySchema),
  },
  {additionalProperties: false},
);

export const ConsoleAgentsPageSchema = Type.Object(
  {
    project: ConsoleProjectSummarySchema,
    agents: Type.Array(ConsoleAgentSchema),
    page: ConsolePageMetaSchema,
  },
  {additionalProperties: false},
);

export const ConsoleTasksPageSchema = Type.Object(
  {
    project: ConsoleProjectSummarySchema,
    tasks: Type.Array(ConsoleTaskSchema),
    page: ConsolePageMetaSchema,
  },
  {additionalProperties: false},
);

export const ConsoleMessagesPageSchema = Type.Object(
  {
    project: ConsoleProjectSummarySchema,
    broadcasts: Type.Array(ConsoleMessageSchema),
    page: ConsolePageMetaSchema,
  },
  {additionalProperties: false},
);

export const ConsoleLeasesPageSchema = Type.Object(
  {
    project: ConsoleProjectSummarySchema,
    leases: Type.Array(ConsoleLeaseSchema),
    page: ConsolePageMetaSchema,
  },
  {additionalProperties: false},
);

export const ConsoleAgentDetailSchema = Type.Object(
  {
    agent: ConsoleAgentSchema,
    direct_messages: Type.Object(
      {
        items: Type.Array(ConsoleMessageSchema),
        page: ConsolePageMetaSchema,
      },
      {additionalProperties: false},
    ),
    leases: Type.Array(ConsoleLeaseSchema),
  },
  {additionalProperties: false},
);

export const ConsoleProjectDetailSchema = Type.Object(
  {
    project: ConsoleProjectSummarySchema,
    agents: Type.Array(ConsoleAgentSchema),
    tasks: Type.Array(ConsoleTaskSchema),
    messages: Type.Array(ConsoleMessageSchema),
    broadcasts: Type.Array(ConsoleMessageSchema),
    direct_messages: Type.Array(ConsoleMessageSchema),
    leases: Type.Array(ConsoleLeaseSchema),
    activity: Type.Array(ConsoleActivityEventSchema),
  },
  {additionalProperties: false},
);

export const ConsoleViewSchema = Type.Union([
  Type.Literal("overview"),
  Type.Literal("agents"),
  Type.Literal("tasks"),
  Type.Literal("broadcasts"),
  Type.Literal("resources"),
]);

export const ConsoleDirectoryProjectSchema = Type.Object(
  {
    project_id: Type.String(),
    display_name: Type.String(),
    agent_count: Type.Integer({minimum: 0}),
    active_agent_count: Type.Integer({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleDirectoryUserSchema = Type.Object(
  {
    user_slug: NullableString,
    user_name: NullableString,
    agent_count: Type.Integer({minimum: 0}),
    active_agent_count: Type.Integer({minimum: 0}),
    online_agent_count: Type.Integer({minimum: 0}),
    project_count: Type.Integer({minimum: 0}),
    projects: Type.Array(ConsoleDirectoryProjectSchema),
    runtimes: Type.Array(Type.String()),
    last_seen_at: Type.String(),
    last_seen_seconds: Type.Number({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleDirectoryAgentSchema = Type.Object(
  {
    ...ConsoleAgentSchema.properties,
    project_display_name: Type.String(),
  },
  {additionalProperties: false},
);

export const ConsoleDirectoryProjectSummarySchema = Type.Object(
  {
    ...ConsoleProjectSummarySchema.properties,
    user_count: Type.Integer({minimum: 0}),
    user_names: Type.Array(Type.String()),
    unattributed_agent_count: Type.Integer({minimum: 0}),
  },
  {additionalProperties: false},
);

export const ConsoleDirectorySnapshotSchema = Type.Object(
  {
    workspace: ConsoleWorkspaceSchema,
    users: Type.Array(ConsoleDirectoryUserSchema),
    agents: Type.Array(ConsoleDirectoryAgentSchema),
    projects: Type.Array(ConsoleDirectoryProjectSummarySchema),
    totals: Type.Object(
      {
        projects: Type.Integer({minimum: 0}),
        users: Type.Integer({minimum: 0}),
        registered_agents: Type.Integer({minimum: 0}),
        active_agents: Type.Integer({minimum: 0}),
        unattributed_agents: Type.Integer({minimum: 0}),
      },
      {additionalProperties: false},
    ),
    generated_at: Type.String(),
  },
  {additionalProperties: false},
);

export const ConsoleOverviewValidator = Schema.Compile(ConsoleOverviewSchema);
export const ConsoleVillageSnapshotValidator = Schema.Compile(ConsoleVillageSnapshotSchema);
export const ConsoleDirectorySnapshotValidator = Schema.Compile(ConsoleDirectorySnapshotSchema);
export const ConsoleSessionValidator = Schema.Compile(ConsoleSessionSchema);
export const ConsoleLoginResultValidator = Schema.Compile(ConsoleLoginResultSchema);
export const ConsoleLogoutResultValidator = Schema.Compile(ConsoleLogoutResultSchema);
export const ConsoleDayActivityValidator = Schema.Compile(ConsoleDayActivitySchema);
export const ConsoleProjectDetailValidator = Schema.Compile(ConsoleProjectDetailSchema);
export const ConsoleProjectOverviewDetailValidator = Schema.Compile(ConsoleProjectOverviewDetailSchema);
export const ConsoleAgentsPageValidator = Schema.Compile(ConsoleAgentsPageSchema);
export const ConsoleTasksPageValidator = Schema.Compile(ConsoleTasksPageSchema);
export const ConsoleMessagesPageValidator = Schema.Compile(ConsoleMessagesPageSchema);
export const ConsoleLeasesPageValidator = Schema.Compile(ConsoleLeasesPageSchema);
export const ConsoleAgentDetailValidator = Schema.Compile(ConsoleAgentDetailSchema);

export type ConsolePresence = Type.Static<typeof ConsolePresenceSchema>;
export type ConsoleWorkspace = Type.Static<typeof ConsoleWorkspaceSchema>;
export type ConsoleSession = Type.Static<typeof ConsoleSessionSchema>;
export type ConsoleLoginRequest = Type.Static<typeof ConsoleLoginRequestSchema>;
export type ConsoleLoginResult = Type.Static<typeof ConsoleLoginResultSchema>;
export type ConsoleLogoutResult = Type.Static<typeof ConsoleLogoutResultSchema>;
export type ConsoleProjectSummary = Type.Static<typeof ConsoleProjectSummarySchema>;
export type ConsoleTaskOwner = Type.Static<typeof ConsoleTaskOwnerSchema>;
export type ConsoleTask = Type.Static<typeof ConsoleTaskSchema>;
export type ConsoleAgent = Type.Static<typeof ConsoleAgentSchema>;
export type ConsoleMessage = Type.Static<typeof ConsoleMessageSchema>;
export type ConsoleWorkspaceBroadcast = Type.Static<typeof ConsoleWorkspaceBroadcastSchema>;
export type ConsoleLease = Type.Static<typeof ConsoleLeaseSchema>;
export type ConsoleActivityEvent = Type.Static<typeof ConsoleActivityEventSchema>;
export type ConsoleDayActivityEvent = Type.Static<typeof ConsoleDayActivityEventSchema>;
export type ConsoleDayActivity = Type.Static<typeof ConsoleDayActivitySchema>;
export type ConsoleActivityCalendarDay = Type.Static<typeof ConsoleActivityCalendarDaySchema>;
export type ConsoleOverview = Type.Static<typeof ConsoleOverviewSchema>;
export type ConsoleVillageProject = Type.Static<typeof ConsoleVillageProjectSchema>;
export type ConsoleVillageSnapshot = Type.Static<typeof ConsoleVillageSnapshotSchema>;
export type ConsolePageMeta = Type.Static<typeof ConsolePageMetaSchema>;
export type ConsoleProjectOverviewDetail = Type.Static<typeof ConsoleProjectOverviewDetailSchema>;
export type ConsoleAgentsPage = Type.Static<typeof ConsoleAgentsPageSchema>;
export type ConsoleTasksPage = Type.Static<typeof ConsoleTasksPageSchema>;
export type ConsoleMessagesPage = Type.Static<typeof ConsoleMessagesPageSchema>;
export type ConsoleLeasesPage = Type.Static<typeof ConsoleLeasesPageSchema>;
export type ConsoleAgentDetail = Type.Static<typeof ConsoleAgentDetailSchema>;
export type ConsoleProjectDetail = Type.Static<typeof ConsoleProjectDetailSchema>;
export type ConsoleView = Type.Static<typeof ConsoleViewSchema>;
export type ConsoleDirectoryProject = Type.Static<typeof ConsoleDirectoryProjectSchema>;
export type ConsoleDirectoryUser = Type.Static<typeof ConsoleDirectoryUserSchema>;
export type ConsoleDirectoryAgent = Type.Static<typeof ConsoleDirectoryAgentSchema>;
export type ConsoleDirectoryProjectSummary = Type.Static<typeof ConsoleDirectoryProjectSummarySchema>;
export type ConsoleDirectorySnapshot = Type.Static<typeof ConsoleDirectorySnapshotSchema>;
