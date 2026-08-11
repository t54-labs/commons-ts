import type Database from "better-sqlite3";
import {RelayDenied, RelayError} from "../contracts/index.js";
import type {
  RelayLeasePayload,
  RelayLeaseRecord,
  RelayLeaseRelease,
  RelayLeaseRenewal,
} from "../contracts/index.js";
import {
  canonicalResourceId,
  isFencedLeaseMode,
  leaseModesConflict,
  posixShellJoin,
  relayLeaseMode,
  relayLeaseTtlSeconds,
} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";

export interface RelayLeaseOperations {
  acquireLease(payload: RelayLeasePayload): RelayLeaseRecord;
  listLeases(projectId: string, activeOnly?: boolean): RelayLeaseRecord[];
  renewLease(leaseId: string, payload: RelayLeasePayload): RelayLeaseRenewal;
  releaseLease(
    leaseId: string,
    holderAgentId?: string | null,
    projectId?: string | null,
    fencingEpoch?: unknown,
  ): RelayLeaseRelease;
}

export interface CreateRelayLeaseOperationsOptions {
  database: Database.Database;
  clock: () => RelayLeaseClockSnapshot;
  makeId: (prefix: CommonsIdPrefix) => string;
  resolveProjectId(projectId: string): string;
  appendAudit(
    eventType: string,
    payload: Record<string, unknown>,
    createdAt: string,
    projectId: string,
    actorAgentId: string | null,
    resourceId?: string | null,
  ): void;
}

export interface RelayLeaseClockSnapshot {
  timestamp: string;
  seconds: number;
}

interface RelayLeaseAgent {
  handle: string | null;
  contact_code: string | null;
}

interface RelayResourceRecord {
  canonical_id: string;
  fencing_epoch: number;
}

type AcquireDecision =
  | {ok: true; lease: RelayLeaseRecord}
  | {ok: false; error: RelayDenied};

type RenewDecision =
  | {ok: true; lease: RelayLeaseRenewal}
  | {ok: false; error: RelayDenied};

function required(payload: RelayLeasePayload, key: string): string {
  const value = payload[key];
  if (value === null || value === undefined || value === "") {
    throw new RelayError(`missing required field: ${key}`);
  }
  if (typeof value !== "string") {
    throw new RelayError(`invalid field type: ${key}`, {
      code: "invalid_field_type",
      details: {field: key, expected: "string"},
    });
  }
  return value;
}

function matchesFencingEpoch(value: unknown, expected: number): boolean {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^-?[0-9]+$/.test(value.trim())
        ? Number(value)
        : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed === expected;
}

function record(row: unknown): RelayLeaseRecord {
  return {...(row as RelayLeaseRecord)};
}

export function createRelayLeaseOperations(
  options: CreateRelayLeaseOperationsOptions,
): RelayLeaseOperations {
  const {database, makeId} = options;

  function touchAgent(projectId: string, agentId: string, timestamp: string): void {
    database
      .prepare(
        `UPDATE agents
         SET heartbeat_at = ?, status = CASE WHEN status = 'offline' THEN 'online' ELSE status END
         WHERE project_id = ? AND agent_id = ?`,
      )
      .run(timestamp, projectId, agentId);
  }

  function ensureResource(
    projectId: string,
    resourceId: string,
    timestamp: string,
  ): RelayResourceRecord {
    const canonicalId = canonicalResourceId(resourceId);
    database
      .prepare(
        `INSERT OR IGNORE INTO resources(
           project_id, canonical_id, fencing_epoch, created_at, updated_at
         ) VALUES(?, ?, 0, ?, ?)`,
      )
      .run(projectId, canonicalId, timestamp, timestamp);
    return database
      .prepare(
        "SELECT canonical_id, fencing_epoch FROM resources WHERE project_id = ? AND canonical_id = ?",
      )
      .get(projectId, canonicalId) as RelayResourceRecord;
  }

  function expireLeases(
    projectId: string,
    clock: RelayLeaseClockSnapshot,
    canonicalResourceId?: string,
  ): void {
    let query = `SELECT * FROM leases
      WHERE project_id = ? AND state = 'active' AND expires_at <= ?`;
    const parameters: Array<string | number> = [projectId, clock.seconds];
    if (canonicalResourceId !== undefined) {
      query += " AND canonical_resource_id = ?";
      parameters.push(canonicalResourceId);
    }
    query += " ORDER BY acquired_at, rowid";
    const expired = database.prepare(query).all(...parameters) as RelayLeaseRecord[];
    for (const lease of expired) {
      const changed = database
        .prepare("UPDATE leases SET state = 'expired' WHERE lease_id = ? AND state = 'active'")
        .run(lease.lease_id).changes;
      if (changed === 0) continue;
      options.appendAudit(
        "lease.expired",
        {lease_id: lease.lease_id, resource_id: lease.resource_id},
        clock.timestamp,
        projectId,
        lease.holder_agent_id,
        lease.resource_id,
      );
    }
  }

  const acquire = database.transaction((payload: RelayLeasePayload): AcquireDecision => {
    const projectId = options.resolveProjectId(required(payload, "project_id"));
    const resourceId = required(payload, "resource_id");
    const mode = relayLeaseMode(payload["mode"]);
    const ttlSeconds = relayLeaseTtlSeconds(payload);
    const holder = required(payload, "holder_agent_id");
    const reason = payload["reason"];
    if (reason !== null && reason !== undefined && typeof reason !== "string") {
      throw new RelayError("invalid field type: reason", {
        code: "invalid_field_type",
        details: {field: "reason", expected: "string or null"},
      });
    }
    const registered = database
      .prepare("SELECT 1 FROM agents WHERE project_id = ? AND agent_id = ?")
      .get(projectId, holder);
    if (!registered) {
      throw new RelayError(`unknown agent: ${holder}`, {code: "agent_not_found"});
    }
    const clock = options.clock();
    touchAgent(projectId, holder, clock.timestamp);
    const resource = ensureResource(projectId, resourceId, clock.timestamp);
    expireLeases(projectId, clock, resource.canonical_id);
    const active = database
      .prepare(
        `SELECT * FROM leases
         WHERE project_id = ? AND canonical_resource_id = ? AND state = 'active'
         ORDER BY acquired_at, rowid`,
      )
      .all(projectId, resource.canonical_id) as RelayLeaseRecord[];
    const conflict = active.find((lease) => leaseModesConflict(lease.mode, mode));
    if (conflict) {
      const holderAgent = database
        .prepare(
          "SELECT handle, contact_code FROM agents WHERE project_id = ? AND agent_id = ?",
        )
        .get(projectId, conflict.holder_agent_id) as RelayLeaseAgent | undefined;
      const coordinationRecipient = holderAgent?.handle
        ? `@${holderAgent.handle}`
        : String(conflict.holder_agent_id);
      const listAction = posixShellJoin([
        "commons",
        "remote",
        "lease",
        "list",
        "--remote",
        "default",
        "--project",
        projectId,
        "--active",
      ]);
      const details: Record<string, unknown> = {
        project_id: projectId,
        resource_id: resourceId,
        mode,
        holder_agent_id: conflict.holder_agent_id,
        holder_handle: holderAgent?.handle ?? null,
        holder_contact_code: holderAgent?.contact_code ?? null,
        holder_lease_id: conflict.lease_id,
        holder_mode: conflict.mode,
        holder_fencing_epoch: conflict.fencing_epoch,
        expires_at: conflict.expires_at,
        coordination_recipient: coordinationRecipient,
        safe_next_actions: [
          posixShellJoin([
            "commons",
            "remote",
            "msg",
            "send",
            coordinationRecipient,
            `Can you release ${resourceId} when done?`,
            "--remote",
            "default",
            "--project",
            projectId,
            "--sender",
            holder,
          ]),
          listAction,
        ],
      };
      if (conflict.holder_agent_id === holder) {
        details["same_holder"] = true;
        details["safe_next_actions"] = [
          posixShellJoin([
            "commons",
            "remote",
            "lease",
            "renew",
            conflict.lease_id,
            "--remote",
            "default",
            "--project",
            projectId,
            "--ttl",
            payload["ttl"] ? String(payload["ttl"]) : `${ttlSeconds}s`,
            "--agent",
            holder,
            "--fencing-epoch",
            String(conflict.fencing_epoch),
          ]),
          listAction,
        ];
      }
      options.appendAudit(
        "lease.denied",
        details,
        clock.timestamp,
        projectId,
        holder,
        resourceId,
      );
      if (details["same_holder"]) {
        return {
          ok: false,
          error: new RelayDenied(
            "lease already held by requesting agent",
            details,
            "lease_already_held",
          ),
        };
      }
      return {ok: false, error: new RelayDenied("lease conflict", details, "lease_conflict")};
    }

    let fencingEpoch = resource.fencing_epoch;
    if (isFencedLeaseMode(mode)) {
      fencingEpoch += 1;
      database
        .prepare(
          `UPDATE resources SET fencing_epoch = ?, updated_at = ?
           WHERE project_id = ? AND canonical_id = ?`,
        )
        .run(fencingEpoch, clock.timestamp, projectId, resource.canonical_id);
    }
    const leaseId = makeId("lease");
    database
      .prepare(
        `INSERT INTO leases(
           lease_id, project_id, resource_id, canonical_resource_id, mode,
           holder_agent_id, reason, state, fencing_epoch, acquired_at, expires_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        leaseId,
        projectId,
        resourceId,
        resource.canonical_id,
        mode,
        holder,
        reason ?? null,
        fencingEpoch,
        clock.timestamp,
        clock.seconds + ttlSeconds,
      );
    options.appendAudit(
      "lease.granted",
      {lease_id: leaseId, resource_id: resourceId, mode, fencing_epoch: fencingEpoch},
      clock.timestamp,
      projectId,
      holder,
      resourceId,
    );
    return {
      ok: true,
      lease: record(database.prepare("SELECT * FROM leases WHERE lease_id = ?").get(leaseId)),
    };
  });

  const list = database.transaction(
    (projectId: string, activeOnly: boolean): RelayLeaseRecord[] => {
      projectId = options.resolveProjectId(projectId);
      expireLeases(projectId, options.clock());
      const stateFilter = activeOnly ? " AND state = 'active'" : "";
      return database
        .prepare(
          `SELECT * FROM leases WHERE project_id = ?${stateFilter}
           ORDER BY acquired_at DESC, rowid`,
        )
        .all(projectId)
        .map(record);
    },
  );

  const renew = database.transaction(
    (leaseId: string, payload: RelayLeasePayload): RenewDecision => {
      const projectId = options.resolveProjectId(required(payload, "project_id"));
      const holderAgentId = required(payload, "holder_agent_id");
      const requestedEpoch = payload["fencing_epoch"];
      if (requestedEpoch === null || requestedEpoch === undefined) {
        throw new RelayError("fencing_epoch is required to renew a lease", {
          code: "fencing_epoch_required",
          details: {lease_id: leaseId, operation: "renew"},
          remediation:
            "List active leases and retry with the exact fencing_epoch for this lease.",
        });
      }
      const ttlSeconds = relayLeaseTtlSeconds(payload);
      let lease = database
        .prepare("SELECT * FROM leases WHERE project_id = ? AND lease_id = ?")
        .get(projectId, leaseId) as RelayLeaseRecord | undefined;
      if (!lease) throw new RelayError(`unknown lease: ${leaseId}`);
      if (!lease.holder_agent_id || holderAgentId !== lease.holder_agent_id) {
        throw new RelayDenied("lease holder mismatch", {lease_id: leaseId});
      }
      if (!matchesFencingEpoch(requestedEpoch, lease.fencing_epoch)) {
        throw new RelayDenied(
          "stale fencing epoch",
          {lease_id: leaseId, expected_fencing_epoch: lease.fencing_epoch},
          "stale_fencing_epoch",
        );
      }
      const clock = options.clock();
      expireLeases(projectId, clock, lease.canonical_resource_id);
      lease = database
        .prepare("SELECT * FROM leases WHERE lease_id = ?")
        .get(leaseId) as RelayLeaseRecord;
      if (lease.state !== "active") {
        return {
          ok: false,
          error: new RelayDenied(
            "cannot renew inactive lease",
            {lease_id: leaseId, state: lease.state},
            "inactive_lease",
          ),
        };
      }
      const previousExpiresAt = lease.expires_at;
      const requestedExpiresAt = clock.seconds + ttlSeconds;
      const expiresAt = Math.max(previousExpiresAt, requestedExpiresAt);
      touchAgent(projectId, holderAgentId, clock.timestamp);
      database
        .prepare("UPDATE leases SET expires_at = ? WHERE lease_id = ? AND state = 'active'")
        .run(expiresAt, leaseId);
      options.appendAudit(
        "lease.renewed",
        {
          lease_id: leaseId,
          resource_id: lease.resource_id,
          fencing_epoch: lease.fencing_epoch,
          previous_expires_at: previousExpiresAt,
          requested_expires_at: requestedExpiresAt,
          expires_at: expiresAt,
          expiry_preserved: expiresAt === previousExpiresAt && requestedExpiresAt < previousExpiresAt,
          ttl_seconds: ttlSeconds,
        },
        clock.timestamp,
        projectId,
        holderAgentId,
        lease.resource_id,
      );
      return {
        ok: true,
        lease: {
          ...record(database.prepare("SELECT * FROM leases WHERE lease_id = ?").get(leaseId)),
          ok: true,
          previous_expires_at: previousExpiresAt,
          ttl_seconds: ttlSeconds,
        },
      };
    },
  );

  const release = database.transaction(
    (
      leaseId: string,
      holderAgentId?: string | null,
      projectId?: string | null,
      fencingEpoch?: unknown,
    ): RelayLeaseRelease => {
      if (projectId) projectId = options.resolveProjectId(projectId);
      const lease = database
        .prepare("SELECT * FROM leases WHERE lease_id = ?")
        .get(leaseId) as RelayLeaseRecord | undefined;
      if (!lease || (projectId && lease.project_id !== projectId)) {
        throw new RelayError(`unknown lease: ${leaseId}`);
      }
      if (!holderAgentId) {
        throw new RelayError("holder_agent_id is required", {code: "lease_holder_required"});
      }
      if (!lease.holder_agent_id || holderAgentId !== lease.holder_agent_id) {
        throw new RelayDenied("lease holder mismatch", {lease_id: leaseId});
      }
      if (fencingEpoch === null || fencingEpoch === undefined) {
        throw new RelayError("fencing_epoch is required to release a lease", {
          code: "fencing_epoch_required",
          details: {lease_id: leaseId, operation: "release"},
          remediation:
            "List active leases and retry with the exact fencing_epoch for this lease.",
        });
      }
      if (!matchesFencingEpoch(fencingEpoch, lease.fencing_epoch)) {
        throw new RelayDenied(
          "stale fencing epoch",
          {lease_id: leaseId, expected_fencing_epoch: lease.fencing_epoch},
          "stale_fencing_epoch",
        );
      }
      if (lease.state === "released") {
        return {ok: true, lease_id: leaseId, state: "released", newly_released: false};
      }
      if (lease.state !== "active") {
        throw new RelayDenied(
          "cannot release inactive lease",
          {lease_id: leaseId, state: lease.state},
          "inactive_lease",
        );
      }
      const clock = options.clock();
      touchAgent(lease.project_id, holderAgentId, clock.timestamp);
      database
        .prepare(
          "UPDATE leases SET state = 'released', released_at = ? WHERE lease_id = ? AND state = 'active'",
        )
        .run(clock.timestamp, leaseId);
      options.appendAudit(
        "lease.released",
        {lease_id: leaseId, resource_id: lease.resource_id},
        clock.timestamp,
        lease.project_id,
        holderAgentId,
        lease.resource_id,
      );
      return {ok: true, lease_id: leaseId, state: "released", newly_released: true};
    },
  );

  return {
    acquireLease: (payload) => {
      const decision = acquire.immediate(payload);
      if (!decision.ok) throw decision.error;
      return decision.lease;
    },
    listLeases: (projectId, activeOnly = false) => list.immediate(projectId, activeOnly),
    renewLease: (leaseId, payload) => {
      const decision = renew.immediate(leaseId, payload);
      if (!decision.ok) throw decision.error;
      return decision.lease;
    },
    releaseLease: (leaseId, holderAgentId, projectId, fencingEpoch) =>
      release.immediate(leaseId, holderAgentId, projectId, fencingEpoch),
  };
}
