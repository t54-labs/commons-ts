import {
  ConsoleActivityCalendarDaySchema,
  ConsoleActivityEventSchema,
  ConsoleAgentDetailSchema,
  ConsoleAgentSchema,
  ConsoleAgentsPageSchema,
  ConsoleDayActivitySchema,
  ConsoleDirectorySnapshotSchema,
  ConsoleLeaseSchema,
  ConsoleLeasesPageSchema,
  ConsoleLoginRequestSchema,
  ConsoleLoginResultSchema,
  ConsoleLogoutResultSchema,
  ConsoleMessageSchema,
  ConsoleMessagesPageSchema,
  ConsoleOverviewSchema,
  ConsolePageMetaSchema,
  ConsoleProjectDetailSchema,
  ConsoleProjectOverviewDetailSchema,
  ConsoleProjectSummarySchema,
  ConsoleSessionSchema,
  ConsoleTaskSchema,
  ConsoleTasksPageSchema,
  ConsoleVillageSnapshotSchema,
  ConsoleWorkspaceSchema,
} from "./console.js";

export const CONSOLE_CONTRACT_VERSION = 1;

type JsonSchema = Record<string, unknown>;

function schemaRef(name: string): JsonSchema {
  return {$ref: `#/components/schemas/${name}`};
}

function jsonResponse(name: string, description = "Successful response"): JsonSchema {
  return {
    description,
    content: {"application/json": {schema: schemaRef(name)}},
  };
}

function collectionSchema(property: string, item: string, paginated: boolean): JsonSchema {
  return {
    type: "object",
    required: ["project", property, ...(paginated ? ["page"] : [])],
    properties: {
      project: schemaRef("ProjectSummary"),
      [property]: {type: "array", items: schemaRef(item)},
      ...(paginated ? {page: schemaRef("PageMeta")} : {}),
    },
    additionalProperties: false,
  };
}

function collectionResponse(property: string, item: string): JsonSchema {
  return {
    description: "Project collection; query parameters select the paginated representation.",
    content: {
      "application/json": {
        schema: {
          oneOf: [collectionSchema(property, item, false), collectionSchema(property, item, true)],
        },
      },
    },
  };
}

export function consoleContractDocument(): Record<string, unknown> {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://github.com/t54-labs/commons-ts/blob/main/packages/agent-commons/protocol/console.schema.json",
    title: "Commons Console Protocol",
    description: "Framework-independent request and response schemas for the private Commons Console API.",
    "x-commons-contract-version": CONSOLE_CONTRACT_VERSION,
    $defs: {
      ActivityCalendarDay: ConsoleActivityCalendarDaySchema,
      ActivityEvent: ConsoleActivityEventSchema,
      Agent: ConsoleAgentSchema,
      AgentDetail: ConsoleAgentDetailSchema,
      AgentsPage: ConsoleAgentsPageSchema,
      DayActivity: ConsoleDayActivitySchema,
      DirectorySnapshot: ConsoleDirectorySnapshotSchema,
      Lease: ConsoleLeaseSchema,
      LeasesPage: ConsoleLeasesPageSchema,
      LoginRequest: ConsoleLoginRequestSchema,
      LoginResult: ConsoleLoginResultSchema,
      LogoutResult: ConsoleLogoutResultSchema,
      Message: ConsoleMessageSchema,
      MessagesPage: ConsoleMessagesPageSchema,
      Overview: ConsoleOverviewSchema,
      PageMeta: ConsolePageMetaSchema,
      ProjectDetail: ConsoleProjectDetailSchema,
      ProjectOverviewDetail: ConsoleProjectOverviewDetailSchema,
      ProjectSummary: ConsoleProjectSummarySchema,
      Session: ConsoleSessionSchema,
      Task: ConsoleTaskSchema,
      TasksPage: ConsoleTasksPageSchema,
      VillageSnapshot: ConsoleVillageSnapshotSchema,
      Workspace: ConsoleWorkspaceSchema,
    },
  };
}

export function consoleOpenApiDocument(): Record<string, unknown> {
  const definitions = consoleContractDocument()["$defs"] as Record<string, JsonSchema>;
  const unauthorized = {
    description: "Console authentication failed.",
    content: {"application/json": {schema: schemaRef("Error")}},
  };
  const projectParameter = {
    name: "projectId",
    in: "path",
    required: true,
    schema: {type: "string", minLength: 1},
  };
  const agentParameter = {
    name: "agentId",
    in: "path",
    required: true,
    schema: {type: "string", minLength: 1},
  };
  const limitParameter = {
    name: "limit",
    in: "query",
    schema: {type: "integer", minimum: 1, maximum: 100},
  };
  const cursorParameter = {name: "cursor", in: "query", schema: {type: "string"}};
  const filterParameter = {name: "filter", in: "query", schema: {type: "string"}};
  const searchParameter = {name: "q", in: "query", schema: {type: "string"}};
  const listParameters = [projectParameter, limitParameter, cursorParameter, filterParameter, searchParameter];
  const consoleSecurity = [{consoleSession: []}];
  return {
    openapi: "3.1.0",
    info: {
      title: "Commons Console API",
      version: String(CONSOLE_CONTRACT_VERSION),
      description: "Read-only operator API exposed by a private Commons Relay.",
    },
    servers: [{url: "/", description: "The current self-hosted Commons Relay"}],
    paths: {
      "/v1/console/session": {
        post: {
          operationId: "createConsoleSession",
          security: [],
          requestBody: {
            required: true,
            content: {"application/json": {schema: schemaRef("LoginRequest")}},
          },
          responses: {200: jsonResponse("LoginResult"), 401: unauthorized},
        },
        get: {
          operationId: "getConsoleSession",
          security: consoleSecurity,
          responses: {200: jsonResponse("Session"), 401: unauthorized},
        },
        delete: {
          operationId: "deleteConsoleSession",
          security: [],
          responses: {200: jsonResponse("LogoutResult")},
        },
      },
      "/v1/console/overview": {
        get: {
          operationId: "getConsoleOverview",
          security: consoleSecurity,
          responses: {200: jsonResponse("Overview"), 401: unauthorized},
        },
      },
      "/v1/console/projects": {
        get: {
          operationId: "listConsoleProjects",
          security: consoleSecurity,
          responses: {
            200: {
              description: "All Relay projects.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["projects"],
                    properties: {projects: {type: "array", items: schemaRef("ProjectSummary")}},
                    additionalProperties: false,
                  },
                },
              },
            },
            401: unauthorized,
          },
        },
      },
      "/v1/console/village": {
        get: {
          operationId: "getConsoleVillage",
          security: consoleSecurity,
          responses: {200: jsonResponse("VillageSnapshot"), 401: unauthorized},
        },
      },
      "/v1/console/directory": {
        get: {
          operationId: "getConsoleDirectory",
          security: consoleSecurity,
          responses: {200: jsonResponse("DirectorySnapshot"), 401: unauthorized},
        },
      },
      "/v1/console/day": {
        get: {
          operationId: "getConsoleDayActivity",
          security: consoleSecurity,
          parameters: [
            {name: "date", in: "query", required: true, schema: {type: "string", format: "date"}},
            {name: "project_id", in: "query", schema: {type: "string"}},
            {...limitParameter, schema: {type: "integer", minimum: 1, maximum: 500}},
            {name: "before", in: "query", schema: {type: "integer", minimum: 1}},
          ],
          responses: {200: jsonResponse("DayActivity"), 401: unauthorized},
        },
      },
      "/v1/console/projects/{projectId}": {
        get: {
          operationId: "getConsoleProject",
          security: consoleSecurity,
          parameters: [projectParameter],
          responses: {200: jsonResponse("ProjectDetail"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/summary": {
        get: {
          operationId: "getConsoleProjectSummary",
          security: consoleSecurity,
          parameters: [projectParameter],
          responses: {200: jsonResponse("ProjectOverviewDetail"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/agents": {
        get: {
          operationId: "listConsoleProjectAgents",
          security: consoleSecurity,
          parameters: listParameters,
          responses: {200: collectionResponse("agents", "Agent"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/agents/{agentId}": {
        get: {
          operationId: "getConsoleAgent",
          security: consoleSecurity,
          parameters: [projectParameter, agentParameter, limitParameter, cursorParameter],
          responses: {200: jsonResponse("AgentDetail"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/tasks": {
        get: {
          operationId: "listConsoleProjectTasks",
          security: consoleSecurity,
          parameters: listParameters,
          responses: {200: collectionResponse("tasks", "Task"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/messages": {
        get: {
          operationId: "listConsoleProjectMessages",
          security: consoleSecurity,
          parameters: listParameters,
          responses: {200: collectionResponse("messages", "Message"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/broadcasts": {
        get: {
          operationId: "listConsoleProjectBroadcasts",
          security: consoleSecurity,
          parameters: listParameters,
          responses: {200: collectionResponse("broadcasts", "Message"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/direct_messages": {
        get: {
          operationId: "listConsoleProjectDirectMessages",
          security: consoleSecurity,
          parameters: listParameters,
          responses: {200: collectionResponse("direct_messages", "Message"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/leases": {
        get: {
          operationId: "listConsoleProjectLeases",
          security: consoleSecurity,
          parameters: listParameters,
          responses: {200: collectionResponse("leases", "Lease"), 401: unauthorized, 404: jsonResponse("Error")},
        },
      },
      "/v1/console/projects/{projectId}/activity": {
        get: {
          operationId: "listConsoleProjectActivity",
          security: consoleSecurity,
          parameters: [projectParameter, limitParameter],
          responses: {
            200: {
              description: "Recent project activity.",
              content: {
                "application/json": {
                  schema: collectionSchema("activity", "ActivityEvent", false),
                },
              },
            },
            401: unauthorized,
            404: jsonResponse("Error"),
          },
        },
      },
      "/v1/console/events": {
        get: {
          operationId: "streamConsoleEvents",
          security: consoleSecurity,
          parameters: [
            {name: "project_id", in: "query", schema: {type: "string"}},
            {name: "after", in: "query", schema: {type: "integer", minimum: 0}},
            {name: "Last-Event-ID", in: "header", schema: {type: "integer", minimum: 0}},
          ],
          responses: {
            200: {
              description: "Durable activity events encoded as Server-Sent Events.",
              content: {
                "text/event-stream": {
                  schema: {type: "string"},
                  "x-commons-event-schema": schemaRef("ActivityEvent"),
                },
              },
            },
            401: unauthorized,
          },
        },
      },
    },
    components: {
      securitySchemes: {
        consoleSession: {type: "apiKey", in: "cookie", name: "commons_console_session"},
      },
      schemas: {
        ...definitions,
        Error: {
          type: "object",
          required: ["error", "error_code", "error_source"],
          properties: {
            error: {type: "string"},
            error_code: {type: "string"},
            error_source: {type: "string", const: "commons-relay"},
            details: {type: "object", additionalProperties: true},
            remediation: {type: "string"},
          },
          additionalProperties: false,
        },
      },
    },
  };
}
