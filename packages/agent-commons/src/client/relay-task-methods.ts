import type {
  RelayTaskListOptions,
  RelayTaskPayload,
  RelayTaskRecord,
} from "../contracts/index.js";
import type {RelayCoordinationContext} from "./relay-method-context.js";
import {invalidTaskResponse, relayTaskRecord} from "./relay-response.js";

export interface RelayTaskMethods {
  createTask(payload: RelayTaskPayload, project?: string): Promise<RelayTaskRecord>;
  updateTask(
    taskId: string,
    payload: RelayTaskPayload,
    project?: string,
  ): Promise<RelayTaskRecord>;
  listTasks(options?: RelayTaskListOptions, project?: string): Promise<RelayTaskRecord[]>;
  getTask(taskId: string, project?: string): Promise<RelayTaskRecord>;
}

async function createTask(
  context: RelayCoordinationContext,
  payload: RelayTaskPayload,
  project?: string,
): Promise<RelayTaskRecord> {
  const requestedProject = context.resolveProject(project);
  const binding = await context.projectBindings.canonicalProject(requestedProject);
  const response = await context.request({
    method: "POST",
    path: "/v1/tasks",
    project: binding.canonicalProjectId,
    payload: context.projectBindings.canonicalProjectPayload(
      payload,
      requestedProject,
      binding.canonicalProjectId,
    ),
    retry: false,
  });
  const task = relayTaskRecord(response, "relay task creation response");
  await context.projectBindings.requireBoundProject(
    task.project_id,
    binding,
    () => invalidTaskResponse("relay task creation response does not match the request context"),
  );
  return task;
}

async function updateTask(
  context: RelayCoordinationContext,
  taskId: string,
  payload: RelayTaskPayload,
  project?: string,
): Promise<RelayTaskRecord> {
  const requestedProject = context.resolveProject(project);
  const binding = await context.projectBindings.canonicalProject(requestedProject);
  const response = await context.request({
    method: "PATCH",
    path: `/v1/tasks/${encodeURIComponent(taskId)}`,
    project: binding.canonicalProjectId,
    payload: context.projectBindings.canonicalProjectPayload(
      payload,
      requestedProject,
      binding.canonicalProjectId,
    ),
    retry: false,
  });
  const task = relayTaskRecord(response, "relay task update response", {taskId});
  await context.projectBindings.requireBoundProject(
    task.project_id,
    binding,
    () => invalidTaskResponse("relay task update response does not match the request context"),
  );
  return task;
}

async function listTasks(
  context: RelayCoordinationContext,
  options: RelayTaskListOptions = {},
  project?: string,
): Promise<RelayTaskRecord[]> {
  const binding = await context.projectBindings.canonicalProject(project);
  const response = await context.request({
    method: "GET",
    path: "/v1/tasks",
    project: binding.canonicalProjectId,
    query: {
      status: options.status,
      owner_agent_id: options.ownerAgentId,
      limit: options.limit ?? 100,
    },
  });
  if (!Array.isArray(response)) {
    throw invalidTaskResponse("relay task list response must be an array");
  }
  const tasks = response.map((item) => relayTaskRecord(item, "relay task list item"));
  const responseProjects = new Set(tasks.map((task) => task.project_id));
  if (responseProjects.size > 1) {
    throw invalidTaskResponse("relay task list items do not match one Project");
  }
  const [responseProject] = responseProjects;
  if (responseProject !== undefined) {
    await context.projectBindings.requireBoundProject(
      responseProject,
      binding,
      () => invalidTaskResponse("relay task list item does not match the request context"),
    );
  }
  return tasks;
}

async function getTask(
  context: RelayCoordinationContext,
  taskId: string,
  project?: string,
): Promise<RelayTaskRecord> {
  const binding = await context.projectBindings.canonicalProject(project);
  const response = await context.request({
    method: "GET",
    path: `/v1/tasks/${encodeURIComponent(taskId)}`,
    project: binding.canonicalProjectId,
  });
  const task = relayTaskRecord(response, "relay task response", {taskId});
  await context.projectBindings.requireBoundProject(
    task.project_id,
    binding,
    () => invalidTaskResponse("relay task response does not match the request context"),
  );
  return task;
}

export function createRelayTaskMethods(context: RelayCoordinationContext): RelayTaskMethods {
  return {
    createTask: (payload, project) => createTask(context, payload, project),
    updateTask: (taskId, payload, project) => updateTask(context, taskId, payload, project),
    listTasks: (options, project) => listTasks(context, options, project),
    getTask: (taskId, project) => getTask(context, taskId, project),
  };
}
