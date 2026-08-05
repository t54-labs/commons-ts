export interface RelayEvent {
  event_id: number;
  project_id: string | null;
  event_type: string;
  actor_agent_id: string | null;
  resource_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}
