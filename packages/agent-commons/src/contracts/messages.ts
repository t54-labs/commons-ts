export type RelayMessagePayload = Readonly<Record<string, unknown>>;

export interface RelayMessageRecord {
  message_id: string;
  project_id: string;
  thread_id: string;
  sender_agent_id: string | null;
  recipient_agent_id: string | null;
  message_type: string;
  audience_policy: string;
  body: string;
  acked_at: string | null;
  created_at: string;
}

export interface RelayInboxMessage extends RelayMessageRecord {
  message_sequence: number;
  acknowledged_by_agent: boolean;
}

export interface RelayInboxOptions {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string | null;
  beforeMessageId?: string | null;
}

export interface RelayInboxPage {
  requested_limit: number;
  effective_limit: number;
  server_limit: number;
  returned_count: number;
  has_more: boolean;
  window_complete: boolean;
  truncated: boolean;
  next_cursor: string | null;
}

export interface RelayInboxResult {
  messages: RelayInboxMessage[];
  page: RelayInboxPage;
}

export interface RelayMessageReceipt {
  agent_id: string;
  acked_at: string;
}

export interface RelayMessageArchive extends RelayMessageRecord {
  receipts: RelayMessageReceipt[];
  receipt_summary: {
    acked_count: number;
    eligible_agent_count: number;
    all_acked: boolean;
    audience_policy: string;
  };
}

export interface RelayMessageAck {
  ok: true;
  message_id: string;
  agent_id: string;
  acked_at: string;
  newly_acked: boolean;
}
