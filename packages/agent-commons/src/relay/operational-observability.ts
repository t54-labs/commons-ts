import {utcTimestamp} from "../core/index.js";

export type RelayOperationalLogLevel = "info" | "warn" | "error";

export interface RelayOperationalLogRecord {
  timestamp: string;
  level: RelayOperationalLogLevel;
  event:
    | "relay.started"
    | "relay.stopped"
    | "relay.request.completed"
    | "relay.stream.opened"
    | "relay.stream.closed";
  service: "commons-relay";
  process_role: "relay";
  protocol_version: 1;
  request_id?: string;
  method?: string;
  route?: string;
  status_code?: number;
  status_class?: string;
  duration_ms?: number;
  error_code?: string;
  active_subscribers?: number;
  listen_host?: string;
  listen_port?: number;
}

export type RelayOperationalLogSink = (record: RelayOperationalLogRecord) => void;

export interface RelayRequestCompletion {
  requestId: string;
  method: string;
  route: string;
  statusCode: number;
  durationMilliseconds: number;
  errorCode?: string;
}

export type RelayDatabaseOperation =
  | "agent_heartbeat"
  | "agent_register"
  | "lease_acquire"
  | "lease_release"
  | "lease_renew"
  | "message_ack"
  | "message_send"
  | "task_create"
  | "task_update";

export type RelayDatabaseOutcome = "denied" | "error" | "success";

export interface RelayDatabaseTransactionCompletion {
  operation: RelayDatabaseOperation;
  outcome: RelayDatabaseOutcome;
  durationMilliseconds: number;
}

export interface RelayOperationalCounters {
  requests: {
    total: number;
    errors: number;
    in_flight: number;
  };
  streams: {
    active: number;
  };
  database_transactions: {
    total: number;
    denied: number;
    errors: number;
  };
  agent_heartbeats: {
    total: number;
  };
  lease_conflicts: {
    total: number;
  };
}

export interface RelayPrometheusStatus {
  ready: boolean;
  migrationsPending: number;
  uncertainLegacyBroadcastReceipts: number | null;
  backup: {
    state: "current" | "missing" | "stale" | "unknown";
    lastSuccessAt: string | null;
    ageSeconds: number | null;
    maxAgeSeconds: number;
  };
}

interface RequestMetric {
  method: string;
  route: string;
  statusClass: string;
  count: number;
  durationSeconds: number;
  durationBuckets: number[];
}

interface DatabaseTransactionMetric {
  operation: RelayDatabaseOperation;
  outcome: RelayDatabaseOutcome;
  count: number;
  durationSeconds: number;
  durationBuckets: number[];
}

const KNOWN_METHODS = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]);
const REQUEST_DURATION_BUCKETS_SECONDS = [
  0.005,
  0.01,
  0.025,
  0.05,
  0.1,
  0.25,
  0.5,
  1,
  2.5,
  5,
  10,
] as const;
const HEARTBEAT_STATUSES = ["busy", "idle", "offline", "online"] as const;
const LEASE_CONFLICT_KINDS = ["other_holder", "same_holder"] as const;

function methodLabel(value: string): string {
  const normalized = value.toUpperCase();
  return KNOWN_METHODS.has(normalized) ? normalized : "OTHER";
}

function routeLabel(value: string): string {
  if (!value.startsWith("/") || value.length > 160 || /[\r\n\0]/u.test(value)) return "unmatched";
  return value;
}

function statusClass(statusCode: number): string {
  if (!Number.isSafeInteger(statusCode) || statusCode < 100 || statusCode > 599) return "unknown";
  return `${Math.trunc(statusCode / 100)}xx`;
}

function finiteDuration(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function metricKey(method: string, route: string, responseClass: string): string {
  return JSON.stringify([method, route, responseClass]);
}

function escapePrometheusLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function metricNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(9).replace(/0+$/u, "").replace(/\.$/u, "");
}

export interface RelayOperationalObserver {
  requestStarted(): void;
  requestCompleted(completion: RelayRequestCompletion): void;
  databaseTransactionCompleted(completion: RelayDatabaseTransactionCompletion): void;
  agentHeartbeat(status: string): void;
  leaseConflict(kind: "other_holder" | "same_holder"): void;
  streamOpened(requestId: string): void;
  streamClosed(requestId: string): void;
  started(host: string, port: number): void;
  stopped(): void;
  snapshot(): RelayOperationalCounters;
  prometheus(status: RelayPrometheusStatus): string;
}

export function createRelayOperationalObserver(
  logSink?: RelayOperationalLogSink,
): RelayOperationalObserver {
  const requestMetrics = new Map<string, RequestMetric>();
  const databaseTransactionMetrics = new Map<string, DatabaseTransactionMetric>();
  const heartbeatCounts = new Map<string, number>(
    HEARTBEAT_STATUSES.map((status) => [status, 0]),
  );
  const leaseConflictCounts = new Map<string, number>(
    LEASE_CONFLICT_KINDS.map((kind) => [kind, 0]),
  );
  let requestTotal = 0;
  let requestErrors = 0;
  let requestsInFlight = 0;
  let activeStreams = 0;
  let databaseTransactionTotal = 0;
  let databaseTransactionDenied = 0;
  let databaseTransactionErrors = 0;
  let heartbeatTotal = 0;
  let leaseConflictTotal = 0;

  function emit(
    record: Omit<
      RelayOperationalLogRecord,
      "timestamp" | "service" | "process_role" | "protocol_version"
    >,
  ): void {
    if (!logSink) return;
    try {
      logSink({
        timestamp: utcTimestamp(),
        service: "commons-relay",
        process_role: "relay",
        protocol_version: 1,
        ...record,
      });
    } catch {
      // Observability must never make Relay coordination unavailable.
    }
  }

  return {
    requestStarted: () => {
      requestsInFlight += 1;
    },
    requestCompleted: (completion) => {
      requestsInFlight = Math.max(0, requestsInFlight - 1);
      requestTotal += 1;
      if (completion.statusCode >= 400) requestErrors += 1;
      const method = methodLabel(completion.method);
      const route = routeLabel(completion.route);
      const responseClass = statusClass(completion.statusCode);
      const key = metricKey(method, route, responseClass);
      const existing = requestMetrics.get(key) ?? {
        method,
        route,
        statusClass: responseClass,
        count: 0,
        durationSeconds: 0,
        durationBuckets: REQUEST_DURATION_BUCKETS_SECONDS.map(() => 0),
      };
      const durationSeconds = finiteDuration(completion.durationMilliseconds) / 1_000;
      existing.count += 1;
      existing.durationSeconds += durationSeconds;
      for (const [index, upperBound] of REQUEST_DURATION_BUCKETS_SECONDS.entries()) {
        if (durationSeconds <= upperBound) existing.durationBuckets[index]! += 1;
      }
      requestMetrics.set(key, existing);
      emit({
        level: completion.statusCode >= 500 ? "error" : completion.statusCode >= 400 ? "warn" : "info",
        event: "relay.request.completed",
        request_id: completion.requestId,
        method,
        route,
        status_code: completion.statusCode,
        status_class: responseClass,
        duration_ms: Math.round(finiteDuration(completion.durationMilliseconds) * 1_000) / 1_000,
        ...(completion.errorCode === undefined ? {} : {error_code: completion.errorCode}),
      });
    },
    databaseTransactionCompleted: (completion) => {
      databaseTransactionTotal += 1;
      if (completion.outcome === "denied") databaseTransactionDenied += 1;
      if (completion.outcome === "error") databaseTransactionErrors += 1;
      const key = JSON.stringify([completion.operation, completion.outcome]);
      const existing = databaseTransactionMetrics.get(key) ?? {
        operation: completion.operation,
        outcome: completion.outcome,
        count: 0,
        durationSeconds: 0,
        durationBuckets: REQUEST_DURATION_BUCKETS_SECONDS.map(() => 0),
      };
      const durationSeconds = finiteDuration(completion.durationMilliseconds) / 1_000;
      existing.count += 1;
      existing.durationSeconds += durationSeconds;
      for (const [index, upperBound] of REQUEST_DURATION_BUCKETS_SECONDS.entries()) {
        if (durationSeconds <= upperBound) existing.durationBuckets[index]! += 1;
      }
      databaseTransactionMetrics.set(key, existing);
    },
    agentHeartbeat: (status) => {
      const normalized = HEARTBEAT_STATUSES.includes(
        status as (typeof HEARTBEAT_STATUSES)[number],
      )
        ? status
        : "online";
      heartbeatTotal += 1;
      heartbeatCounts.set(normalized, (heartbeatCounts.get(normalized) ?? 0) + 1);
    },
    leaseConflict: (kind) => {
      leaseConflictTotal += 1;
      leaseConflictCounts.set(kind, (leaseConflictCounts.get(kind) ?? 0) + 1);
    },
    streamOpened: (requestId) => {
      activeStreams += 1;
      emit({
        level: "info",
        event: "relay.stream.opened",
        request_id: requestId,
        active_subscribers: activeStreams,
      });
    },
    streamClosed: (requestId) => {
      activeStreams = Math.max(0, activeStreams - 1);
      emit({
        level: "info",
        event: "relay.stream.closed",
        request_id: requestId,
        active_subscribers: activeStreams,
      });
    },
    started: (host, port) => {
      emit({
        level: "info",
        event: "relay.started",
        listen_host: host,
        listen_port: port,
      });
    },
    stopped: () => emit({level: "info", event: "relay.stopped"}),
    snapshot: () => ({
      requests: {total: requestTotal, errors: requestErrors, in_flight: requestsInFlight},
      streams: {active: activeStreams},
      database_transactions: {
        total: databaseTransactionTotal,
        denied: databaseTransactionDenied,
        errors: databaseTransactionErrors,
      },
      agent_heartbeats: {total: heartbeatTotal},
      lease_conflicts: {total: leaseConflictTotal},
    }),
    prometheus: (status) => {
      const lines = [
        "# HELP commons_relay_ready Whether the Relay database is ready for coordination requests.",
        "# TYPE commons_relay_ready gauge",
        `commons_relay_ready ${status.ready ? "1" : "0"}`,
        "# HELP commons_relay_sse_subscribers Current open Relay SSE streams.",
        "# TYPE commons_relay_sse_subscribers gauge",
        `commons_relay_sse_subscribers ${activeStreams}`,
        "# HELP commons_relay_http_requests_in_flight Current HTTP requests being processed.",
        "# TYPE commons_relay_http_requests_in_flight gauge",
        `commons_relay_http_requests_in_flight ${requestsInFlight}`,
        "# HELP commons_relay_http_request_errors_total Completed Relay HTTP requests with an error response.",
        "# TYPE commons_relay_http_request_errors_total counter",
        `commons_relay_http_request_errors_total ${requestErrors}`,
        "# HELP commons_relay_migrations_pending Expected Relay migrations not yet applied.",
        "# TYPE commons_relay_migrations_pending gauge",
        `commons_relay_migrations_pending ${status.migrationsPending}`,
        "# HELP commons_relay_legacy_broadcast_receipts_uncertain Legacy broadcast acknowledgements without attributable actors.",
        "# TYPE commons_relay_legacy_broadcast_receipts_uncertain gauge",
        `commons_relay_legacy_broadcast_receipts_uncertain ${status.uncertainLegacyBroadcastReceipts ?? 0}`,
        "# HELP commons_relay_backup_current Whether the last verified Relay backup is within policy age.",
        "# TYPE commons_relay_backup_current gauge",
        `commons_relay_backup_current ${status.backup.state === "current" ? "1" : "0"}`,
        "# HELP commons_relay_backup_age_seconds Age of the last verified Relay backup.",
        "# TYPE commons_relay_backup_age_seconds gauge",
        `commons_relay_backup_age_seconds ${status.backup.ageSeconds ?? 0}`,
        "# HELP commons_relay_backup_last_success_timestamp_seconds Unix timestamp of the last verified Relay backup.",
        "# TYPE commons_relay_backup_last_success_timestamp_seconds gauge",
        `commons_relay_backup_last_success_timestamp_seconds ${status.backup.lastSuccessAt === null ? 0 : Math.floor(Date.parse(status.backup.lastSuccessAt) / 1_000)}`,
        "# HELP commons_relay_backup_max_age_seconds Maximum accepted age for a current Relay backup.",
        "# TYPE commons_relay_backup_max_age_seconds gauge",
        `commons_relay_backup_max_age_seconds ${status.backup.maxAgeSeconds}`,
        "# HELP commons_relay_agent_heartbeats_total Successful Agent heartbeats recorded by status.",
        "# TYPE commons_relay_agent_heartbeats_total counter",
        ...HEARTBEAT_STATUSES.map(
          (heartbeatStatus) =>
            `commons_relay_agent_heartbeats_total{status="${heartbeatStatus}"} ${heartbeatCounts.get(heartbeatStatus) ?? 0}`,
        ),
        "# HELP commons_relay_lease_conflicts_total Lease acquisition denials by bounded conflict kind.",
        "# TYPE commons_relay_lease_conflicts_total counter",
        ...LEASE_CONFLICT_KINDS.map(
          (kind) =>
            `commons_relay_lease_conflicts_total{kind="${kind}"} ${leaseConflictCounts.get(kind) ?? 0}`,
        ),
        "# HELP commons_relay_database_transactions_total Relay database transactions by operation and outcome.",
        "# TYPE commons_relay_database_transactions_total counter",
      ];
      const metrics = [...requestMetrics.values()].toSorted((left, right) =>
        metricKey(left.method, left.route, left.statusClass).localeCompare(
          metricKey(right.method, right.route, right.statusClass),
        ),
      );
      const databaseMetrics = [...databaseTransactionMetrics.values()].toSorted((left, right) =>
        JSON.stringify([left.operation, left.outcome]).localeCompare(
          JSON.stringify([right.operation, right.outcome]),
        ),
      );
      for (const metric of databaseMetrics) {
        const labels = `operation="${metric.operation}",outcome="${metric.outcome}"`;
        lines.push(`commons_relay_database_transactions_total{${labels}} ${metric.count}`);
      }
      lines.push(
        "# HELP commons_relay_http_requests_total Completed Relay HTTP requests.",
        "# TYPE commons_relay_http_requests_total counter",
      );
      for (const metric of metrics) {
        const labels = `method="${escapePrometheusLabel(metric.method)}",route="${escapePrometheusLabel(metric.route)}",status_class="${escapePrometheusLabel(metric.statusClass)}"`;
        lines.push(`commons_relay_http_requests_total{${labels}} ${metric.count}`);
      }
      lines.push(
        "# HELP commons_relay_database_transaction_duration_seconds Relay database transaction duration histogram.",
        "# TYPE commons_relay_database_transaction_duration_seconds histogram",
      );
      for (const metric of databaseMetrics) {
        const labels = `operation="${metric.operation}",outcome="${metric.outcome}"`;
        for (const [index, upperBound] of REQUEST_DURATION_BUCKETS_SECONDS.entries()) {
          lines.push(
            `commons_relay_database_transaction_duration_seconds_bucket{${labels},le="${upperBound}"} ${metric.durationBuckets[index]}`,
          );
        }
        lines.push(
          `commons_relay_database_transaction_duration_seconds_bucket{${labels},le="+Inf"} ${metric.count}`,
          `commons_relay_database_transaction_duration_seconds_count{${labels}} ${metric.count}`,
          `commons_relay_database_transaction_duration_seconds_sum{${labels}} ${metricNumber(metric.durationSeconds)}`,
        );
      }
      lines.push(
        "# HELP commons_relay_http_request_duration_seconds Relay HTTP request duration histogram.",
        "# TYPE commons_relay_http_request_duration_seconds histogram",
      );
      for (const metric of metrics) {
        const labels = `method="${escapePrometheusLabel(metric.method)}",route="${escapePrometheusLabel(metric.route)}",status_class="${escapePrometheusLabel(metric.statusClass)}"`;
        for (const [index, upperBound] of REQUEST_DURATION_BUCKETS_SECONDS.entries()) {
          lines.push(
            `commons_relay_http_request_duration_seconds_bucket{${labels},le="${upperBound}"} ${metric.durationBuckets[index]}`,
          );
        }
        lines.push(
          `commons_relay_http_request_duration_seconds_bucket{${labels},le="+Inf"} ${metric.count}`,
          `commons_relay_http_request_duration_seconds_count{${labels}} ${metric.count}`,
          `commons_relay_http_request_duration_seconds_sum{${labels}} ${metricNumber(metric.durationSeconds)}`,
        );
      }
      lines.push("");
      return lines.join("\n");
    },
  };
}
