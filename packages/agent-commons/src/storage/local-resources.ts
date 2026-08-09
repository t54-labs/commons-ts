import type Database from "better-sqlite3";
import {CommonsError, PolicyDenied, RELAY_LEASE_MODES} from "../contracts/index.js";
import type {RelayLeaseMode, RelayLeaseState} from "../contracts/index.js";
import {
  canonicalLocalResourceId,
  isFencedLeaseMode,
  leaseModesConflict,
  parseTtlSeconds,
  posixShellJoin,
} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAuditEvent} from "./local-store.js";

export interface LocalResourceRecord {
  resource_id: string;
  canonical_id: string;
  description: string | null;
  fencing_epoch: number;
  created_at: string;
  updated_at: string;
}

export interface LocalResourceAliasRecord {
  alias: string;
  canonical_id: string;
}

export interface LocalLeaseRecord {
  lease_id: string;
  resource_id: string;
  canonical_resource_id: string;
  mode: RelayLeaseMode;
  holder_agent_id: string | null;
  reason: string | null;
  state: RelayLeaseState;
  fencing_epoch: number;
  acquired_at: string;
  expires_at: number;
  released_at: string | null;
}

export interface LocalResourceView extends LocalResourceRecord {
  leases: LocalLeaseRecord[];
  aliases: LocalResourceAliasRecord[];
}

export interface LocalLeaseAcquireInput {
  resourceId: string;
  mode?: RelayLeaseMode | string;
  ttl?: string;
  holderAgentId?: string | null;
  reason?: string | null;
}

export interface LocalLeaseRenewInput {
  ttl?: string;
  holderAgentId?: string | null;
  fencingEpoch?: number | null;
}

export interface LocalLeaseReleaseInput {
  holderAgentId?: string | null;
  fencingEpoch?: number | null;
}

export interface LocalLeaseForceReleaseInput {
  reason: string;
  actorAgentId?: string | null;
}

export interface LocalMutation<T> {
  value: T;
  audits: LocalAuditEvent[];
  changedLeases?: LocalLeaseRecord[];
}

export interface LocalLeaseMutation {
  lease: LocalLeaseRecord;
  audits: LocalAuditEvent[];
}

export type LocalLeaseDecision =
  | {
      ok: true;
      lease: LocalLeaseRecord;
      audits: LocalAuditEvent[];
      changedLeases: LocalLeaseRecord[];
    }
  | {
      ok: false;
      error: PolicyDenied;
      audits: LocalAuditEvent[];
      changedLeases: LocalLeaseRecord[];
    };

export interface LocalResourceAliasMutation {
  alias: LocalResourceAliasRecord;
  resource: LocalResourceRecord;
  audits: LocalAuditEvent[];
}

export interface LocalLeaseConflictView {
  resource_id: string;
  mode: RelayLeaseMode;
  conflicts: LocalLeaseRecord[];
}

export interface LocalResourceOperations {
  addResourceAlias(alias: string, canonicalResource: string): LocalResourceAliasMutation;
  listResources(): LocalResourceRecord[];
  showResource(resourceId: string): LocalResourceView;
  acquireLease(input: LocalLeaseAcquireInput): LocalLeaseDecision;
  listLeases(activeOnly?: boolean): LocalLeaseRecord[];
  leaseConflicts(resourceId: string, mode?: RelayLeaseMode | string): LocalMutation<LocalLeaseConflictView>;
  renewLease(leaseId: string, input?: LocalLeaseRenewInput): LocalLeaseDecision;
  releaseLease(leaseId: string, input?: LocalLeaseReleaseInput): LocalLeaseMutation;
  forceReleaseLease(
    leaseId: string,
    input: LocalLeaseForceReleaseInput,
  ): LocalLeaseMutation;
}

export interface LocalResourceClockSnapshot {
  timestamp: string;
  seconds: number;
}

interface LocalExpiryMutation {
  audits: LocalAuditEvent[];
  leases: LocalLeaseRecord[];
}

export interface CreateLocalResourceOperationsOptions {
  database: Database.Database;
  clock(): LocalResourceClockSnapshot;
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

function record<T>(value: unknown): T {
  return {...(value as T)};
}

function localLeaseMode(value: unknown): RelayLeaseMode {
  const mode = value ? String(value) : "write";
  if (!(RELAY_LEASE_MODES as readonly string[]).includes(mode)) {
    throw new CommonsError(`invalid lease mode: ${mode}`, {code: "invalid_lease_mode"});
  }
  return mode as RelayLeaseMode;
}

function localLeaseTtlSeconds(ttl: string | undefined): number {
  let seconds: number;
  try {
    seconds = parseTtlSeconds(ttl);
  } catch (error: unknown) {
    throw new CommonsError(`invalid lease ttl: ${String(ttl ?? "")}`, {
      code: "invalid_lease_ttl",
      cause: error,
    });
  }
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new CommonsError("lease ttl must be greater than zero", {
      code: "invalid_lease_ttl",
    });
  }
  return seconds;
}

function validateOptionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  throw new CommonsError(`invalid field type: ${field}`, {
    code: "invalid_field_type",
    details: {field, expected: "string or null"},
  });
}

function assertFencingEpoch(
  value: number | null | undefined,
  expected: number,
  leaseId: string,
): void {
  if (value === null || value === undefined) return;
  if (!Number.isSafeInteger(value) || value !== expected) {
    throw new PolicyDenied(
      "stale fencing epoch",
      {lease_id: leaseId, expected_fencing_epoch: expected},
      "stale_fencing_epoch",
    );
  }
}

export function createLocalResourceOperations(
  options: CreateLocalResourceOperationsOptions,
): LocalResourceOperations {
  const {database} = options;

  function resolveResourceId(resourceId: string): string {
    const normalized = canonicalLocalResourceId(resourceId);
    const alias = database
      .prepare("SELECT canonical_id FROM resource_aliases WHERE alias = ?")
      .get(normalized) as {canonical_id: string} | undefined;
    return alias?.canonical_id ?? normalized;
  }

  function ensureResource(
    resourceId: string,
    clock: LocalResourceClockSnapshot,
    description: string | null = null,
  ): LocalResourceRecord {
    const canonical = resolveResourceId(resourceId);
    const existing = database
      .prepare("SELECT * FROM resources WHERE canonical_id = ?")
      .get(canonical) as LocalResourceRecord | undefined;
    if (existing) return record(existing);
    database
      .prepare(
        `INSERT INTO resources(
          resource_id, canonical_id, description, fencing_epoch, created_at, updated_at
        ) VALUES(?, ?, ?, 0, ?, ?)`,
      )
      .run(resourceId, canonical, description, clock.timestamp, clock.timestamp);
    return record(
      database.prepare("SELECT * FROM resources WHERE canonical_id = ?").get(canonical),
    );
  }

  function expireLeases(
    canonicalResourceId: string | undefined,
    clock: LocalResourceClockSnapshot,
  ): LocalExpiryMutation {
    let query = `SELECT * FROM leases
      WHERE state = 'active' AND expires_at <= ?`;
    const parameters: Array<string | number> = [clock.seconds];
    if (canonicalResourceId !== undefined) {
      query += " AND canonical_resource_id = ?";
      parameters.push(canonicalResourceId);
    }
    query += " ORDER BY acquired_at, rowid";
    const leases = database.prepare(query).all(...parameters) as LocalLeaseRecord[];
    const audits: LocalAuditEvent[] = [];
    const changedLeases: LocalLeaseRecord[] = [];
    for (const lease of leases) {
      const changed = database
        .prepare("UPDATE leases SET state = 'expired' WHERE lease_id = ? AND state = 'active'")
        .run(lease.lease_id).changes;
      if (changed === 0) continue;
      audits.push(
        options.appendAudit(
          "lease.expired",
          {lease_id: lease.lease_id, resource_id: lease.resource_id},
          clock.timestamp,
          lease.holder_agent_id,
          null,
          lease.resource_id,
        ),
      );
      changedLeases.push(
        record(database.prepare("SELECT * FROM leases WHERE lease_id = ?").get(lease.lease_id)),
      );
    }
    return {audits, leases: changedLeases};
  }

  const addAlias = database.transaction(
    (aliasValue: string, canonicalResource: string): LocalResourceAliasMutation => {
      const clock = options.clock();
      const resource = ensureResource(canonicalResource, clock);
      const alias = canonicalLocalResourceId(aliasValue);
      const existingAlias = database
        .prepare("SELECT canonical_id FROM resource_aliases WHERE alias = ?")
        .get(alias) as LocalResourceAliasRecord | undefined;
      if (existingAlias && existingAlias.canonical_id !== resource.canonical_id) {
        throw new PolicyDenied(
          "resource alias already points to another canonical resource",
          {
            alias,
            existing_canonical_id: existingAlias.canonical_id,
            requested_canonical_id: resource.canonical_id,
          },
          "resource_alias_conflict",
          "Keep the existing alias or choose a new alias for the requested resource.",
        );
      }
      if (alias !== resource.canonical_id) {
        const aliasResource = database
          .prepare("SELECT * FROM resources WHERE canonical_id = ?")
          .get(alias) as LocalResourceRecord | undefined;
        if (aliasResource) {
          const dependentAliases = database
            .prepare("SELECT alias FROM resource_aliases WHERE canonical_id = ? ORDER BY alias")
            .pluck()
            .all(alias) as string[];
          const leaseIds = database
            .prepare(
              "SELECT lease_id FROM leases WHERE canonical_resource_id = ? ORDER BY acquired_at, rowid",
            )
            .pluck()
            .all(alias) as string[];
          if (
            dependentAliases.length > 0 ||
            leaseIds.length > 0 ||
            aliasResource.fencing_epoch > 0
          ) {
            const activeLeaseIds = database
              .prepare(
                "SELECT lease_id FROM leases WHERE canonical_resource_id = ? AND state = 'active' ORDER BY acquired_at, rowid",
              )
              .pluck()
              .all(alias) as string[];
            throw new PolicyDenied(
              "resource alias would bypass existing lease history",
              {
                alias,
                existing_canonical_id: alias,
                requested_canonical_id: resource.canonical_id,
                lease_ids: leaseIds,
                active_lease_ids: activeLeaseIds,
                dependent_aliases: dependentAliases,
                fencing_epoch: aliasResource.fencing_epoch,
              },
              "resource_alias_conflict",
              "Choose an unused alias. Existing resource ownership and fencing history cannot be remapped.",
            );
          }
          database.prepare("DELETE FROM resources WHERE canonical_id = ?").run(alias);
        }
      }
      database
        .prepare("INSERT OR REPLACE INTO resource_aliases(alias, canonical_id) VALUES(?, ?)")
        .run(alias, resource.canonical_id);
      const audit = options.appendAudit(
        "resource.alias_added",
        {alias, canonical_id: resource.canonical_id},
        clock.timestamp,
        null,
        null,
        resource.resource_id,
      );
      return {alias: {alias, canonical_id: resource.canonical_id}, resource, audits: [audit]};
    },
  );

  const show = database.transaction((resourceId: string): LocalResourceView => {
    const clock = options.clock();
    const resource = ensureResource(resourceId, clock);
    expireLeases(resource.canonical_id, clock);
    const leases = database
      .prepare(
        "SELECT * FROM leases WHERE canonical_resource_id = ? ORDER BY acquired_at DESC, rowid DESC",
      )
      .all(resource.canonical_id)
      .map((value) => record<LocalLeaseRecord>(value));
    const aliases = database
      .prepare("SELECT * FROM resource_aliases WHERE canonical_id = ? ORDER BY alias")
      .all(resource.canonical_id)
      .map((value) => record<LocalResourceAliasRecord>(value));
    return {...resource, leases, aliases};
  });

  const list = database.transaction((activeOnly: boolean): LocalLeaseRecord[] => {
    expireLeases(undefined, options.clock());
    const filter = activeOnly ? " WHERE state = 'active'" : "";
    return (
      database
        .prepare(`SELECT * FROM leases${filter} ORDER BY acquired_at DESC, rowid DESC`)
        .all() as LocalLeaseRecord[]
    ).map((value) => record<LocalLeaseRecord>(value));
  });

  const acquire = database.transaction((input: LocalLeaseAcquireInput): LocalLeaseDecision => {
    const mode = localLeaseMode(input.mode);
    const ttlSeconds = localLeaseTtlSeconds(input.ttl);
    const holderAgentId = validateOptionalString(input.holderAgentId, "holder_agent_id");
    const reason = validateOptionalString(input.reason, "reason");
    const clock = options.clock();
    const resource = ensureResource(input.resourceId, clock);
    const expiry = expireLeases(resource.canonical_id, clock);
    const audits = [...expiry.audits];
    const active = database
      .prepare(
        `SELECT * FROM leases
         WHERE canonical_resource_id = ? AND state = 'active'
         ORDER BY acquired_at, rowid`,
      )
      .all(resource.canonical_id) as LocalLeaseRecord[];
    const conflict = active.find((lease) => leaseModesConflict(lease.mode, mode));
    if (conflict) {
      const safeNextActions: string[] = [];
      if (conflict.holder_agent_id) {
        const sendAction = [
          "commons",
          "msg",
          "send",
          conflict.holder_agent_id,
          `Can you release ${input.resourceId} when done?`,
        ];
        if (holderAgentId) sendAction.push("--sender", holderAgentId);
        safeNextActions.push(posixShellJoin(sendAction));
      }
      safeNextActions.push(
        posixShellJoin([
          "commons",
          "lease",
          "conflicts",
          input.resourceId,
          "--mode",
          mode,
        ]),
      );
      const details = {
        resource_id: input.resourceId,
        mode,
        holder_agent_id: conflict.holder_agent_id,
        holder_lease_id: conflict.lease_id,
        holder_mode: conflict.mode,
        expires_at: conflict.expires_at,
        safe_next_actions: safeNextActions,
      };
      audits.push(
        options.appendAudit(
          "lease.denied",
          details,
          clock.timestamp,
          holderAgentId,
          null,
          input.resourceId,
        ),
      );
      return {
        ok: false,
        error: new PolicyDenied(`lease conflict for ${input.resourceId}`, details),
        audits,
        changedLeases: expiry.leases,
      };
    }

    let fencingEpoch = resource.fencing_epoch;
    if (isFencedLeaseMode(mode)) {
      fencingEpoch += 1;
      database
        .prepare("UPDATE resources SET fencing_epoch = ?, updated_at = ? WHERE canonical_id = ?")
        .run(fencingEpoch, clock.timestamp, resource.canonical_id);
    }
    const leaseId = options.makeId("lease");
    database
      .prepare(
        `INSERT INTO leases(
          lease_id, resource_id, canonical_resource_id, mode, holder_agent_id, reason,
          state, fencing_epoch, acquired_at, expires_at, released_at
        ) VALUES(?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)`,
      )
      .run(
        leaseId,
        input.resourceId,
        resource.canonical_id,
        mode,
        holderAgentId,
        reason,
        fencingEpoch,
        clock.timestamp,
        clock.seconds + ttlSeconds,
      );
    audits.push(
      options.appendAudit(
        "lease.granted",
        {
          lease_id: leaseId,
          resource_id: input.resourceId,
          mode,
          fencing_epoch: fencingEpoch,
          reason,
        },
        clock.timestamp,
        holderAgentId,
        null,
        input.resourceId,
      ),
    );
    const lease = record<LocalLeaseRecord>(
      database.prepare("SELECT * FROM leases WHERE lease_id = ?").get(leaseId),
    );
    return {
      ok: true,
      lease,
      audits,
      changedLeases: [...expiry.leases, lease],
    };
  });

  const conflicts = database.transaction(
    (resourceId: string, requestedMode?: RelayLeaseMode | string) => {
      const mode = localLeaseMode(requestedMode);
      const clock = options.clock();
      const resource = ensureResource(resourceId, clock);
      const expiry = expireLeases(resource.canonical_id, clock);
      const active = database
        .prepare(
          "SELECT * FROM leases WHERE canonical_resource_id = ? AND state = 'active' ORDER BY acquired_at, rowid",
        )
        .all(resource.canonical_id) as LocalLeaseRecord[];
      return {
        value: {
          resource_id: resourceId,
          mode,
          conflicts: active
            .filter((lease) => leaseModesConflict(lease.mode, mode))
            .map((value) => record<LocalLeaseRecord>(value)),
        },
        audits: expiry.audits,
        changedLeases: expiry.leases,
      } satisfies LocalMutation<LocalLeaseConflictView>;
    },
  );

  const renew = database.transaction(
    (leaseId: string, input: LocalLeaseRenewInput): LocalLeaseDecision => {
      const ttlSeconds = localLeaseTtlSeconds(input.ttl);
      const holderAgentId = validateOptionalString(input.holderAgentId, "holder_agent_id");
      const lease = database
        .prepare("SELECT * FROM leases WHERE lease_id = ?")
        .get(leaseId) as LocalLeaseRecord | undefined;
      if (!lease) throw new CommonsError(`unknown lease: ${leaseId}`);
      if (holderAgentId && lease.holder_agent_id && holderAgentId !== lease.holder_agent_id) {
        throw new PolicyDenied("lease holder mismatch", {lease_id: leaseId});
      }
      assertFencingEpoch(input.fencingEpoch, lease.fencing_epoch, leaseId);
      const clock = options.clock();
      const expiry = expireLeases(lease.canonical_resource_id, clock);
      const audits = [...expiry.audits];
      const currentLease = database
        .prepare("SELECT * FROM leases WHERE lease_id = ?")
        .get(leaseId) as LocalLeaseRecord;
      if (currentLease.state !== "active") {
        return {
          ok: false,
          error: new PolicyDenied(
            "cannot renew inactive lease",
            {lease_id: leaseId, state: currentLease.state},
            "inactive_lease",
          ),
          audits,
          changedLeases: expiry.leases,
        };
      }
      const previousExpiresAt = currentLease.expires_at;
      const requestedExpiresAt = clock.seconds + ttlSeconds;
      const expiresAt = Math.max(previousExpiresAt, requestedExpiresAt);
      database.prepare("UPDATE leases SET expires_at = ? WHERE lease_id = ?").run(expiresAt, leaseId);
      audits.push(
        options.appendAudit(
          "lease.renewed",
          {
            lease_id: leaseId,
            resource_id: currentLease.resource_id,
            fencing_epoch: currentLease.fencing_epoch,
            previous_expires_at: previousExpiresAt,
            requested_expires_at: requestedExpiresAt,
            expires_at: expiresAt,
            expiry_preserved: expiresAt === previousExpiresAt && requestedExpiresAt < previousExpiresAt,
            ttl_seconds: ttlSeconds,
          },
          clock.timestamp,
          holderAgentId,
          null,
          currentLease.resource_id,
        ),
      );
      const renewedLease = record<LocalLeaseRecord>(
        database.prepare("SELECT * FROM leases WHERE lease_id = ?").get(leaseId),
      );
      return {
        ok: true,
        lease: renewedLease,
        audits,
        changedLeases: [...expiry.leases, renewedLease],
      };
    },
  );

  const release = database.transaction(
    (leaseId: string, input: LocalLeaseReleaseInput): LocalLeaseMutation => {
      const holderAgentId = validateOptionalString(input.holderAgentId, "holder_agent_id");
      const lease = database
        .prepare("SELECT * FROM leases WHERE lease_id = ?")
        .get(leaseId) as LocalLeaseRecord | undefined;
      if (!lease) throw new CommonsError(`unknown lease: ${leaseId}`);
      if (holderAgentId && lease.holder_agent_id && holderAgentId !== lease.holder_agent_id) {
        throw new PolicyDenied("lease holder mismatch", {lease_id: leaseId});
      }
      assertFencingEpoch(input.fencingEpoch, lease.fencing_epoch, leaseId);
      if (lease.state === "released") {
        return {lease: record(lease), audits: []};
      }
      if (lease.state !== "active") {
        throw new PolicyDenied(
          "cannot release inactive lease",
          {lease_id: leaseId, state: lease.state},
          "inactive_lease",
        );
      }
      const clock = options.clock();
      const result = database
        .prepare(
          "UPDATE leases SET state = 'released', released_at = ? WHERE lease_id = ? AND state = 'active'",
        )
        .run(clock.timestamp, leaseId);
      if (result.changes !== 1) {
        throw new CommonsError(`lease state changed while releasing: ${leaseId}`, {
          code: "lease_release_race",
          details: {lease_id: leaseId},
        });
      }
      const audit = options.appendAudit(
        "lease.released",
        {lease_id: leaseId, resource_id: lease.resource_id},
        clock.timestamp,
        holderAgentId,
        null,
        lease.resource_id,
      );
      return {
        lease: record(database.prepare("SELECT * FROM leases WHERE lease_id = ?").get(leaseId)),
        audits: [audit],
      };
    },
  );

  const forceRelease = database.transaction(
    (leaseId: string, input: LocalLeaseForceReleaseInput): LocalLeaseMutation => {
      if (!input.reason) throw new CommonsError("force release requires a reason");
      const actorAgentId = validateOptionalString(input.actorAgentId, "actor_agent_id");
      const lease = database
        .prepare("SELECT * FROM leases WHERE lease_id = ?")
        .get(leaseId) as LocalLeaseRecord | undefined;
      if (!lease) throw new CommonsError(`unknown lease: ${leaseId}`);
      const clock = options.clock();
      database
        .prepare(
          "UPDATE leases SET state = 'force_released', released_at = ? WHERE lease_id = ? AND state = 'active'",
        )
        .run(clock.timestamp, leaseId);
      const audit = options.appendAudit(
        "lease.force_released",
        {lease_id: leaseId, reason: input.reason},
        clock.timestamp,
        actorAgentId,
        null,
        lease.resource_id,
      );
      return {
        lease: record(database.prepare("SELECT * FROM leases WHERE lease_id = ?").get(leaseId)),
        audits: [audit],
      };
    },
  );

  return {
    addResourceAlias: (alias, canonicalResource) => addAlias.immediate(alias, canonicalResource),
    listResources: () =>
      (
        database.prepare("SELECT * FROM resources ORDER BY canonical_id").all() as LocalResourceRecord[]
      ).map((value) => record<LocalResourceRecord>(value)),
    showResource: (resourceId) => show.immediate(resourceId),
    acquireLease: (input) => acquire.immediate(input),
    listLeases: (activeOnly = false) => list.immediate(activeOnly),
    leaseConflicts: (resourceId, mode) => conflicts.immediate(resourceId, mode),
    renewLease: (leaseId, input = {}) => renew.immediate(leaseId, input),
    releaseLease: (leaseId, input = {}) => release.immediate(leaseId, input),
    forceReleaseLease: (leaseId, input) => forceRelease.immediate(leaseId, input),
  };
}
