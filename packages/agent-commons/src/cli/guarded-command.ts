import {spawn} from "node:child_process";
import {constants as osConstants} from "node:os";
import type {CommonsEnvironment} from "../config/index.js";
import {CommonsError, PolicyDenied, RemotePolicyDenied} from "../contracts/index.js";
import {parseTtlSeconds} from "../core/index.js";
import {CliUsageError, parseOptions} from "./argv.js";
import type {
  GuardedCoordinationSession,
  GuardedLeaseGrant,
} from "./guarded-coordination.js";
import type {LocalCommandResult} from "./local-command-support.js";

export interface GuardedCommandDependencies {
  environment: CommonsEnvironment;
  cwd: string;
  coordination(): GuardedCoordinationSession | Promise<GuardedCoordinationSession>;
  signal?: AbortSignal;
  ownershipCheckIntervalMs?: number;
  terminationGraceMs?: number;
}

interface ChildOutcome {
  exitCode: number;
  stderr: string;
  stdout: string;
}

interface ParsedGuardedArgv {
  command: string[];
  options: Record<string, string | undefined>;
}

interface GuardedSignalLifecycle {
  signal: AbortSignal;
  forwardedSignal(): NodeJS.Signals;
  subscribe(listener: (signal: NodeJS.Signals, count: number) => void): () => void;
  cleanup(): void;
}

interface GuardedCommandPolicy {
  mode: string;
  ttl: string;
  reason: string | null;
  allowMode?: boolean;
  defaultCommand?: readonly string[];
  missingCommandError: string;
  usage: string;
}

type OperationalWrapperCommand = "db" | "git" | "server";

function splitGuardedArgv(argv: readonly string[]): {options: string[]; command: string[]} {
  const options: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === undefined) continue;
    if (item === "--") return {options, command: argv.slice(index + 1)};
    if (!item.startsWith("--")) return {options, command: argv.slice(index)};
    options.push(item);
    if (item.includes("=")) continue;
    const value = argv[index + 1];
    if (value !== undefined) {
      options.push(value);
      index += 1;
    }
  }
  return {options, command: []};
}

function parseGuardedArgv(
  argv: readonly string[],
  policy: GuardedCommandPolicy,
): ParsedGuardedArgv {
  const split = splitGuardedArgv(argv);
  return {
    options: parseOptions(
      split.options,
      [
        {name: "--resource", required: true},
        ...(policy.allowMode ? [{name: "--mode"}] : []),
        {name: "--ttl"},
        {name: "--reason"},
        {name: "--agent"},
      ],
      policy.usage,
    ),
    command: split.command,
  };
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (signal === null) return 1;
  const number = osConstants.signals[signal];
  return typeof number === "number" ? 128 + number : 1;
}

function guardedSignalLifecycle(external?: AbortSignal): GuardedSignalLifecycle {
  if (external) {
    return {
      signal: external,
      forwardedSignal: () => "SIGTERM",
      subscribe: () => () => undefined,
      cleanup: () => undefined,
    };
  }
  const controller = new AbortController();
  let forwardedSignal: NodeJS.Signals = "SIGTERM";
  let signalCount = 0;
  const listeners = new Set<(signal: NodeJS.Signals, count: number) => void>();
  const notify = (signal: NodeJS.Signals): void => {
    forwardedSignal = signal;
    signalCount += 1;
    for (const listener of listeners) listener(signal, signalCount);
    if (!controller.signal.aborted) controller.abort();
  };
  const onSigint = (): void => {
    notify("SIGINT");
  };
  const onSigterm = (): void => {
    notify("SIGTERM");
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return {
    signal: controller.signal,
    forwardedSignal: () => forwardedSignal,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cleanup: () => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      listeners.clear();
    },
  };
}

async function runChild(
  command: readonly string[],
  dependencies: GuardedCommandDependencies,
  lifecycle: GuardedSignalLifecycle,
  lease: GuardedLeaseGrant,
): Promise<ChildOutcome> {
  const executable = command[0];
  if (!executable) throw new CommonsError("missing command after --");
  return new Promise<ChildOutcome>((resolvePromise, reject) => {
    const childEnvironment: NodeJS.ProcessEnv = {
      ...process.env,
      ...dependencies.environment,
      COMMONS_LEASE_ID: lease.lease_id,
      COMMONS_RESOURCE_ID: lease.resource_id,
      COMMONS_LEASE_MODE: lease.mode,
      COMMONS_FENCING_EPOCH: String(lease.fencing_epoch),
      ...(lease.project_id === undefined ? {} : {COMMONS_PROJECT_ID: lease.project_id}),
    };
    if (lease.project_id === undefined) delete childEnvironment["COMMONS_PROJECT_ID"];
    const child = spawn(executable, command.slice(1), {
      cwd: dependencies.cwd,
      detached: process.platform !== "win32",
      env: childEnvironment,
      shell: false,
      stdio: ["inherit", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let terminationStarted = false;
    let escalationTimer: NodeJS.Timeout | undefined;
    const forwardSignal = (signal: NodeJS.Signals): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall through to the direct child when the process group is already gone.
        }
      }
      child.kill(signal);
    };
    const forceTermination = (): void => {
      if (escalationTimer !== undefined) clearTimeout(escalationTimer);
      escalationTimer = undefined;
      forwardSignal("SIGKILL");
    };
    const beginTermination = (signal: NodeJS.Signals): void => {
      if (terminationStarted) return;
      terminationStarted = true;
      forwardSignal(signal);
      escalationTimer = setTimeout(
        forceTermination,
        Math.max(100, dependencies.terminationGraceMs ?? 5_000),
      );
      escalationTimer.unref();
    };
    const onSignal = (signal: NodeJS.Signals, count: number): void => {
      if (count > 1) forceTermination();
      else beginTermination(signal);
    };
    const onAbort = (): void => beginTermination(lifecycle.forwardedSignal());
    const unsubscribe = lifecycle.subscribe(onSignal);
    const cleanup = (): void => {
      lifecycle.signal.removeEventListener("abort", onAbort);
      unsubscribe();
      if (escalationTimer !== undefined) clearTimeout(escalationTimer);
    };
    lifecycle.signal.addEventListener("abort", onAbort, {once: true});
    if (lifecycle.signal.aborted) onAbort();
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        exitCode: code ?? signalExitCode(signal),
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

interface GuardedMaintenance {
  stop(): Promise<void>;
}

function startGuardedMaintenance(
  intervalMs: number,
  task: () => Promise<void>,
  onError: (error: unknown) => void,
): GuardedMaintenance {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> | undefined;
  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      inFlight = task()
        .catch((error: unknown) => {
          stopped = true;
          onError(error);
        })
        .finally(() => {
          inFlight = undefined;
          schedule();
        });
    }, intervalMs);
    timer.unref();
  };
  schedule();
  return {
    stop: async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight;
    },
  };
}

async function executeGuardedCommand(
  argv: readonly string[],
  dependencies: GuardedCommandDependencies,
  policy: GuardedCommandPolicy,
): Promise<LocalCommandResult> {
  const parsed = parseGuardedArgv(argv, policy);
  const command = parsed.command.length === 0 ? [...(policy.defaultCommand ?? [])] : parsed.command;
  if (command.length === 0) {
    return {value: {error: policy.missingCommandError}, exitCode: 2};
  }
  const lifecycle = guardedSignalLifecycle(dependencies.signal);
  if (lifecycle.signal.aborted) {
    lifecycle.cleanup();
    throw new CommonsError("guarded command cancelled before launch", {
      code: "guarded_command_cancelled",
    });
  }
  const resourceId = parsed.options["resource"] ?? "";
  const mode = policy.allowMode ? (parsed.options["mode"] ?? policy.mode) : policy.mode;
  const ttl = parsed.options["ttl"] ?? policy.ttl;
  const reason = parsed.options["reason"] ?? policy.reason;
  const actorAgentId = parsed.options["agent"] ?? null;
  let session: GuardedCoordinationSession | undefined;
  let lease: GuardedLeaseGrant | undefined;
  let operationId: string | null = null;
  let leaseOwned = false;
  try {
    const activeSession = await dependencies.coordination();
    session = activeSession;
    lease = await activeSession.acquireLease({
      resourceId,
      mode,
      ttl,
      reason,
      holderAgentId: actorAgentId,
    });
    leaseOwned = true;
    if (lifecycle.signal.aborted) {
      throw new CommonsError("guarded command cancelled before launch", {
        code: "guarded_command_cancelled",
      });
    }
    const renewalController = new AbortController();
    const childLifecycle: GuardedSignalLifecycle = {
      signal: AbortSignal.any([lifecycle.signal, renewalController.signal]),
      forwardedSignal: () =>
        lifecycle.signal.aborted ? lifecycle.forwardedSignal() : "SIGTERM",
      subscribe: (listener) => lifecycle.subscribe(listener),
      cleanup: () => undefined,
    };
    const ttlMilliseconds = parseTtlSeconds(ttl) * 1_000;
    const renewalIntervalMs = Math.max(250, Math.floor(ttlMilliseconds / 2));
    const ownershipCheckIntervalMs = dependencies.ownershipCheckIntervalMs
      ?? Math.min(
        activeSession.maxOwnershipCheckIntervalMs,
        Math.max(250, Math.floor(ttlMilliseconds / 4)),
      );
    let renewalError: unknown;
    const loseLease = (error: unknown): void => {
      if (renewalError !== undefined) return;
      renewalError = error;
      leaseOwned = false;
      renewalController.abort();
    };
    const assertLeaseOwnership = async (): Promise<void> => {
      if (lease === undefined) return;
      const persisted = await activeSession.inspectLease(lease.lease_id);
      const expectedHolder = actorAgentId ?? null;
      if (
        persisted === undefined
        || persisted.state !== "active"
        || persisted.fencing_epoch !== lease.fencing_epoch
        || persisted.holder_agent_id !== expectedHolder
      ) {
        throw new CommonsError("guarded lease is no longer owned by this operation", {
          code: "guarded_lease_lost",
          details: {
            lease_id: lease.lease_id,
            fencing_epoch: lease.fencing_epoch,
            state: persisted?.state ?? "missing",
          },
        });
      }
      if (persisted.expires_at * 1_000 <= Date.now()) {
        const expiresAt = await activeSession.renewLease(lease, ttl);
        lease = {...lease, expires_at: expiresAt};
      }
    };
    try {
      await assertLeaseOwnership();
    } catch (error: unknown) {
      loseLease(error);
      throw error;
    }
    operationId = await activeSession.startOperation({
      leaseId: lease.lease_id,
      resourceId: lease.resource_id,
      mode: lease.mode,
      ttl,
      reason,
      holderAgentId: actorAgentId,
      command,
    });
    const renewalMaintenance = startGuardedMaintenance(
      renewalIntervalMs,
      async () => {
        if (lease === undefined || renewalError !== undefined) return;
        const expiresAt = await activeSession.renewLease(lease, ttl);
        lease = {...lease, expires_at: expiresAt};
      },
      loseLease,
    );
    const ownershipMaintenance = startGuardedMaintenance(
      ownershipCheckIntervalMs,
      assertLeaseOwnership,
      loseLease,
    );
    let outcome: ChildOutcome;
    try {
      outcome = await runChild(command, dependencies, childLifecycle, lease);
    } catch (error: unknown) {
      const errorType = typeof (error as NodeJS.ErrnoException).code === "string"
        ? (error as NodeJS.ErrnoException).code
        : error instanceof Error
          ? error.name
          : undefined;
      await activeSession.finishOperation(operationId, {
        state: "failed",
        exitCode: 127,
        actorAgentId,
        ...(errorType === undefined ? {} : {errorType}),
      });
      const message = error instanceof Error ? error.message : String(error);
      throw new CommonsError(`unable to start wrapped command: ${message}`, {cause: error});
    } finally {
      await Promise.all([renewalMaintenance.stop(), ownershipMaintenance.stop()]);
    }
    if (renewalError === undefined) {
      try {
        await assertLeaseOwnership();
      } catch (error: unknown) {
        loseLease(error);
      }
    }
    if (renewalError !== undefined) {
      await activeSession.finishOperation(operationId, {
        state: "failed",
        exitCode: outcome.exitCode,
        actorAgentId,
      });
      if (
        (renewalError instanceof PolicyDenied || renewalError instanceof RemotePolicyDenied)
        && renewalError.code !== "inactive_lease"
      ) {
        throw renewalError;
      }
      const message = renewalError instanceof Error ? renewalError.message : String(renewalError);
      throw new CommonsError(`guarded lease renewal failed: ${message}`, {
        code: "guarded_lease_renewal_failed",
        cause: renewalError,
        details: {lease_id: lease.lease_id, fencing_epoch: lease.fencing_epoch},
      });
    }
    await activeSession.finishOperation(operationId, {
      state: outcome.exitCode === 0 ? "completed" : "failed",
      exitCode: outcome.exitCode,
      actorAgentId,
    });
    return {
      value: {
        ...(operationId === null ? {} : {operation_id: operationId}),
        lease,
        exit_code: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
      },
      exitCode: outcome.exitCode,
    };
  } finally {
    try {
      if (session !== undefined && lease !== undefined && leaseOwned) {
        await session.releaseLease(lease);
      }
    } finally {
      try {
        await session?.close();
      } finally {
        lifecycle.cleanup();
      }
    }
  }
}

export async function executeGuardedRunCommand(
  argv: readonly string[],
  dependencies: GuardedCommandDependencies,
): Promise<LocalCommandResult> {
  return executeGuardedCommand(argv, dependencies, {
    mode: "write",
    ttl: "30m",
    reason: null,
    allowMode: true,
    missingCommandError: "missing command after --",
    usage:
      "usage: commons run --resource RESOURCE [--mode MODE] [--ttl TTL] [--reason REASON] [--agent AGENT] -- command ...",
  });
}

export async function executeDeployCommand(
  argv: readonly string[],
  dependencies: GuardedCommandDependencies,
): Promise<LocalCommandResult> {
  if (argv[0] !== "staging") {
    const usage = "usage: commons deploy {staging} ...";
    const actual = argv[0] === undefined
      ? "the following arguments are required: deploy_cmd"
      : `argument deploy_cmd: invalid choice: '${argv[0]}' (choose from 'staging')`;
    throw new CliUsageError(actual, usage);
  }
  return executeGuardedCommand(argv.slice(1), dependencies, {
    mode: "exclusive",
    ttl: "30m",
    reason: "staging deploy",
    missingCommandError: "missing deploy command after --",
    usage:
      "usage: commons deploy staging --resource RESOURCE [--ttl TTL] [--reason REASON] [--agent AGENT] -- command ...",
  });
}

export async function executeOperationalWrapperCommand(
  command: OperationalWrapperCommand,
  argv: readonly string[],
  dependencies: GuardedCommandDependencies,
): Promise<LocalCommandResult> {
  const configurations: Record<
    OperationalWrapperCommand,
    {subcommand: string; destination: string; policy: GuardedCommandPolicy}
  > = {
    db: {
      subcommand: "migrate",
      destination: "db_cmd",
      policy: {
        mode: "maintenance",
        ttl: "30m",
        reason: "database migration",
        missingCommandError: "missing migration command after --",
        usage:
          "usage: commons db migrate --resource RESOURCE [--ttl TTL] [--reason REASON] [--agent AGENT] -- command ...",
      },
    },
    git: {
      subcommand: "push",
      destination: "git_cmd",
      policy: {
        mode: "write",
        ttl: "15m",
        reason: "git push",
        defaultCommand: ["git", "push"],
        missingCommandError: "missing git push command",
        usage:
          "usage: commons git push --resource RESOURCE [--ttl TTL] [--reason REASON] [--agent AGENT] [-- command ...]",
      },
    },
    server: {
      subcommand: "restart",
      destination: "server_cmd",
      policy: {
        mode: "exclusive",
        ttl: "10m",
        reason: "server restart",
        missingCommandError: "missing restart command after --",
        usage:
          "usage: commons server restart --resource RESOURCE [--ttl TTL] [--reason REASON] [--agent AGENT] -- command ...",
      },
    },
  };
  const configuration = configurations[command];
  if (argv[0] !== configuration.subcommand) {
    const usage = `usage: commons ${command} {${configuration.subcommand}} ...`;
    const actual = argv[0] === undefined
      ? `the following arguments are required: ${configuration.destination}`
      : `argument ${configuration.destination}: invalid choice: '${argv[0]}' (choose from '${configuration.subcommand}')`;
    throw new CliUsageError(actual, usage);
  }
  return executeGuardedCommand(argv.slice(1), dependencies, configuration.policy);
}

export async function executeBrowserCommand(
  argv: readonly string[],
  dependencies: GuardedCommandDependencies,
): Promise<LocalCommandResult> {
  const commandUsage = "usage: commons browser {claim} ...";
  if (argv[0] !== "claim") {
    const actual = argv[0] === undefined
      ? "the following arguments are required: browser_cmd"
      : `argument browser_cmd: invalid choice: '${argv[0]}' (choose from 'claim')`;
    throw new CliUsageError(actual, commandUsage);
  }
  const profile = argv[1];
  const usage =
    "usage: commons browser claim profile [--mode MODE] [--ttl TTL] [--reason REASON] [--agent AGENT]";
  if (profile === undefined || profile.startsWith("--")) {
    throw new CliUsageError("the following arguments are required: profile", usage);
  }
  const options = parseOptions(
    argv.slice(2),
    [{name: "--mode"}, {name: "--ttl"}, {name: "--reason"}, {name: "--agent"}],
    usage,
  );
  const session = await dependencies.coordination();
  try {
    return {
      value: await session.acquireLease({
        resourceId: `browser-profile:${profile}`,
        mode: options["mode"] ?? "exclusive",
        ttl: options["ttl"] ?? "20m",
        reason: options["reason"] ?? "browser profile claim",
        holderAgentId: options["agent"] ?? null,
      }),
      exitCode: 0,
    };
  } finally {
    await session.close();
  }
}
