/**
 * Supervisor ↔ session-worker IPC protocol.
 *
 * The daemon supervisor (`daemonServer.ts`) owns the client-facing socket,
 * routing and the session registry; every active session lives in its own
 * worker process (`sessionWorker.ts`) so process-level state such as
 * `@anthropic-ai/sandbox-runtime`'s `initialize()` is per session and a worker
 * crash can only take down its own session.
 *
 * Messages carry the same JSON-RPC method names as the socket protocol for
 * session-scoped requests; supervisor-only operations use the `internal:*`
 * namespace. Responses echo the request `id` in either direction: the
 * supervisor sends requests/notifications to a worker, and a worker can send an
 * `internal:hostForkedSession` call back to the supervisor (branchSession
 * detach) and receive a response on the same channel.
 */

import type {
  InitializeParams,
  RequestMethod,
  ServerNotificationMethod,
} from "./protocol.js";

export type InternalWorkerMethod =
  | "internal:shutdown"
  | "internal:addSystemReminder"
  | "internal:reloadConfiguration"
  | "internal:reloadPlugins"
  | "internal:resetRuntimeDeps";

/** A request sent from supervisor to worker. */
export interface SessionWorkerRequestMessage {
  kind: "request";
  id: number;
  method: RequestMethod | InternalWorkerMethod;
  params?: unknown;
  sessionId?: string;
}

/** A client notification forwarded from supervisor to worker. */
export interface SessionWorkerNotificationMessage {
  kind: "notification";
  method: string;
  params?: unknown;
}

/** A server notification emitted by a worker for the supervisor to fan out. */
export interface SessionWorkerEventMessage {
  kind: "event";
  method: ServerNotificationMethod;
  params?: unknown;
  sessionId?: string;
}

/** A worker → supervisor call (the reverse direction for hosted callbacks). */
export interface SessionWorkerCallMessage {
  kind: "call";
  id: number;
  method: "internal:hostForkedSession";
  params?: unknown;
}

/** Response to a request/call in either direction. */
export interface SessionWorkerResponseMessage {
  kind: "response";
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

export type WorkerToSupervisorMessage =
  | SessionWorkerResponseMessage
  | SessionWorkerEventMessage
  | SessionWorkerCallMessage;

export type SupervisorToWorkerMessage =
  | SessionWorkerRequestMessage
  | SessionWorkerNotificationMessage
  | SessionWorkerResponseMessage;

export type SessionWorkerMessage =
  | SupervisorToWorkerMessage
  | WorkerToSupervisorMessage;

export interface WorkerShutdownParams {
  /**
   * Also wait for background work a `destroy` started (worktree removal).
   * The `destroy` reply itself must not wait for it, but the worker must not
   * exit while that removal is still running or the worktree is left behind.
   */
  waitForBackgroundWork?: boolean;
}

export interface WorkerAddSystemReminderParams {
  sessionId: string;
  reminder: string;
}

export interface HostForkedSessionCallParams {
  initialize: InitializeParams;
  systemReminder?: string;
}

export interface SessionWorkerExitEvent {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the worker could not be spawned or failed before exiting. */
  error?: string;
}

export interface SessionWorkerSpawnOptions {
  /** Daemon socket address — diagnostics/child environment only. */
  socketPath: string;
  /** Present when restoring an existing session from disk. */
  restoreSessionId?: string;
}

/**
 * One spawned worker process. The supervisor talks to it only through this
 * interface, so tests can substitute an in-process endpoint or a fixture
 * process without touching the routing code.
 */
export type SessionWorkerTerminationSignal = "SIGTERM" | "SIGKILL";

export interface SessionWorkerProcess {
  readonly pid: number | undefined;
  /**
   * POSIX process start token captured right after spawn (Linux `/proc`
   * starttime; elsewhere `ps -o lstart= -p` with `LC_ALL=C TZ=UTC`). Together
   * with the pid it lets the supervisor reject PID reuse before signalling.
   */
  readonly startToken?: string;
  send(message: SupervisorToWorkerMessage, onSent?: () => void): boolean;
  onMessage(listener: (message: WorkerToSupervisorMessage) => void): void;
  onExit(listener: (event: SessionWorkerExitEvent) => void): void;
  /** Force-kill the worker process (and its process tree, best effort). */
  kill(): void;
  /**
   * Signal the worker's process tree (POSIX: process group `-pid` with a
   * direct-pid fallback; Windows: taskkill for SIGKILL). Omitted by in-process
   * test doubles, whose fake pids must never reach the OS.
   */
  signal?(signal: SessionWorkerTerminationSignal): void;
  /**
   * Whether the worker pid or any process in its process group is still
   * alive. Used to bound the SIGTERM → grace → SIGKILL reaper after an exit.
   */
  isProcessTreeAlive?(): boolean;
}

export type SessionWorkerFactory = (
  options: SessionWorkerSpawnOptions,
) => SessionWorkerProcess;

const INTERNAL_ERROR_CODE = -32603;

/** Serialize a thrown value into the wire error shape shared by both sides. */
export function serializeWorkerError(error: unknown): {
  code: number;
  message: string;
} {
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "number"
      ? (error as { code: number }).code
      : INTERNAL_ERROR_CODE;
  const message = error instanceof Error ? error.message : String(error);
  return { code, message };
}

/** Rebuild an Error carrying the wire error code. */
export function deserializeWorkerError(error: {
  code: number;
  message: string;
}): Error & { code?: number } {
  const rebuilt = new Error(error.message) as Error & { code?: number };
  rebuilt.code = error.code;
  return rebuilt;
}
