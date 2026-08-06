export const RELAY_LEASE_MODES = [
  "observe",
  "read",
  "write",
  "exclusive",
  "maintenance",
] as const;

export type RelayLeaseMode = (typeof RELAY_LEASE_MODES)[number];
export type RelayLeaseState = "active" | "expired" | "released" | "force_released";
export type RelayLeasePayload = Readonly<Record<string, unknown>>;

export interface RelayLeaseRecord {
  lease_id: string;
  project_id: string;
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

export interface RelayLeaseRenewal extends RelayLeaseRecord {
  ok: true;
  previous_expires_at: number;
  ttl_seconds: number;
}

export interface RelayLeaseRelease {
  ok: true;
  lease_id: string;
  state: "released";
  newly_released: boolean;
}
