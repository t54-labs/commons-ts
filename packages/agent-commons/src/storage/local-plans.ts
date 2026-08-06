import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import {renderPlanDiff} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAuditEvent} from "./local-store.js";

export interface LocalPlanRecord {
  plan_id: string;
  task_id: string;
  version: number;
  summary: string | null;
  body: string | null;
  created_by: string | null;
  created_at: string;
}

export interface LocalPlanPublishInput {
  taskId: string;
  summary?: string | null;
  body?: string | null;
  createdBy?: string | null;
}

export interface LocalPlanMutation {
  plan: LocalPlanRecord;
  audit: LocalAuditEvent;
}

export interface LocalPlanDiffResult {
  task_id: string;
  from: number;
  to: number;
  diff: string;
}

export interface LocalPlanOperations {
  publishPlan(input: LocalPlanPublishInput): LocalPlanMutation;
  showPlans(taskId: string): LocalPlanRecord[];
  diffPlans(taskId: string, fromVersion: number, toVersion: number): LocalPlanDiffResult;
}

export interface CreateLocalPlanOperationsOptions {
  database: Database.Database;
  now(): string;
  makeId(prefix: CommonsIdPrefix): string;
  appendAudit(
    eventType: string,
    payload: Record<string, unknown>,
    createdAt: string,
    actorAgentId: string | null,
    taskId?: string | null,
    resourceId?: string | null,
  ): LocalAuditEvent;
}

function planRecord(value: unknown): LocalPlanRecord {
  return {...(value as LocalPlanRecord)};
}

export function createLocalPlanOperations(
  options: CreateLocalPlanOperationsOptions,
): LocalPlanOperations {
  const publishPlan = options.database.transaction((input: LocalPlanPublishInput) => {
    const version = Number(
      options.database
        .prepare("SELECT COALESCE(MAX(version), 0) FROM plans WHERE task_id = ?")
        .pluck()
        .get(input.taskId),
    ) + 1;
    const planId = options.makeId("plan");
    const timestamp = options.now();
    const summary = input.summary ?? null;
    const body = input.body ?? null;
    const createdBy = input.createdBy ?? null;
    options.database
      .prepare(
        `INSERT INTO plans(plan_id, task_id, version, summary, body, created_by, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(planId, input.taskId, version, summary, body, createdBy, timestamp);
    const audit = options.appendAudit(
      "plan.published",
      {plan_id: planId, task_id: input.taskId, version, summary},
      timestamp,
      createdBy,
      input.taskId,
    );
    const plan = options.database
      .prepare("SELECT * FROM plans WHERE plan_id = ?")
      .get(planId);
    return {plan: planRecord(plan), audit};
  });

  function showPlans(taskId: string): LocalPlanRecord[] {
    return options.database
      .prepare("SELECT * FROM plans WHERE task_id = ? ORDER BY version")
      .all(taskId)
      .map(planRecord);
  }

  return {
    publishPlan: (input) => publishPlan.immediate(input),
    showPlans,
    diffPlans: (taskId, fromVersion, toVersion) => {
      const plans = new Map(showPlans(taskId).map((plan) => [plan.version, plan]));
      const from = plans.get(fromVersion);
      if (!from) throw new CommonsError(`unknown plan version for ${taskId}: ${fromVersion}`);
      const to = plans.get(toVersion);
      if (!to) throw new CommonsError(`unknown plan version for ${taskId}: ${toVersion}`);
      return {
        task_id: taskId,
        from: fromVersion,
        to: toVersion,
        diff: renderPlanDiff({
          taskId,
          from: {version: from.version, summary: from.summary, body: from.body},
          to: {version: to.version, summary: to.summary, body: to.body},
        }),
      };
    },
  };
}
