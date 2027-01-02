/**
 * DaemonServer — supervisor process for resident background sessions.
 *
 * `lewis daemon …` subcommands (`src/daemon/commands.ts`) start it on demand
 * (`lewis --daemon <socket>`, detached, see there) and talk to it over a
 * local socket (unix domain socket on POSIX, Windows named pipe); any other
 * client can attach the same way, including through a tunnel (`ssh -L`).
 *
 * The supervisor owns the listening socket, the client connections, session →
 * worker routing, the permission-id remapping that keeps `perm_N` ids unique
 * across workers, and the global/disk-only RPCs (a control AgentBridge with no
 * sessions). Every active session lives in its own worker subprocess
 * (`sessionWorker.ts`), so process-global state in the SDK or sandbox-runtime
 * belongs to that session alone and a worker crash only drops its session.
 *
 * The supervisor is resident: it keeps running (and sessions keep generating)
 * while no client is connected and never auto-exits once work settles. It goes
 * away when told to shut down gracefully (`lewis daemon stop` / `restart`,
 * retiring workers so transcripts flush), when killed externally (reboot,
 * `pkill` — workers notice the closed IPC channel and clean up themselves), and
 * the next client that finds the socket absent starts a fresh daemon on demand.
 *
 * Worker lifecycle policy:
 * - Lazy: a worker is spawned on the first `initialize` for a session; one
 *   worker hosts one active session.
 * - Re-attach: `initialize` with a `restoreSessionId` of a live session is
 *   routed to that session's worker (never a second agent writing the same
 *   transcript); concurrent restores of the same id are serialized through a
 *   per-id gate.
 * - Destroy: routed to the worker, then the worker is retired
 *   (`internal:shutdown` with `waitForBackgroundWork`, so a backgrounded
 *   worktree removal is not cut off by process exit).
 * - Crash: an unexpected worker exit drops only that session's mapping, rejects
 *   its in-flight requests, clears its pending permissions and leaves the
 *   supervisor and every other session untouched. Crashed sessions are NOT
 *   auto-restarted — the client re-attaches by restoring from disk.
 * - Supervisor crash: workers see IPC `disconnect`, run cleanup and exit on
 *   their own (bounded by the worker-side timeout).
 */

import net from "net";
import * as fs from "fs";
import { AgentBridge, type AgentBridgeOptions, RpcError } from "./agentBridge.js";
import { spawnHidden } from "../core/utils/execFileHidden.js";
import {
  type ProcessTreeCaptureMode,
  type ProcessTreeOperations,
  type ProcessTreeSnapshot,
  captureProcessTreeSnapshot,
  createProcessTreeOperations,
  createProcessTreeSnapshot,
  isTrackedProcessTreeAlive,
  readProcessStartTokenSync,
  signalProcessTreeSnapshot,
} from "./processTree.js";
import type {
  DaemonInfo,
  InitializeParams,
  ServerNotificationMethod,
} from "../core/types/stdioProtocol.js";
import {
  type ClientNotificationMethod,
  type RequestMethod,
  INTERNAL_ERROR,
  INVALID_PARAMS,
} from "./protocol.js";
import { readDaemonIdentity } from "../daemon/daemonIdentity.js";
import { JsonRpcConnection, type JsonRpcHandler } from "./jsonRpcConnection.js";
import {
  describeListenError,
  isWindowsPipeName,
} from "../daemon/socketPath.js";
import {
  type HostForkedSessionCallParams,
  type InternalWorkerMethod,
  type SessionWorkerCallMessage,
  type SessionWorkerEventMessage,
  type SessionWorkerExitEvent,
  type SessionWorkerFactory,
  type SessionWorkerProcess,
  type SessionWorkerRequestMessage,
  type SessionWorkerResponseMessage,
  type SessionWorkerSpawnOptions,
  type SessionWorkerTerminationSignal,
  type SupervisorToWorkerMessage,
  type WorkerToSupervisorMessage,
  deserializeWorkerError,
  serializeWorkerError,
} from "./sessionWorkerProtocol.js";

export const DEFAULT_WORKER_SHUTDOWN_TIMEOUT_MS = 30_000;
export const DEFAULT_WORKER_TERMINATION_GRACE_MS = 1_500;

export interface DaemonServerOptions {
  socketPath: string;
  /** Forwarded to the control bridge (daemon identity, global settings). */
  bridgeOptions?: AgentBridgeOptions;
  /** Override identity advertised by `getDaemonInfo` (tests). */
  daemonInfo?: DaemonInfo;
  /** Test seam: create an in-process worker endpoint instead of spawning. */
  createWorker?: SessionWorkerFactory;
  /** How long a retiring worker gets to answer shutdown and exit. */
  workerShutdownTimeoutMs?: number;
  /**
   * Grace period between SIGTERM and SIGKILL when a worker (or its leftover
   * process group) has to be terminated forcibly. Defaults to 1500ms.
   */
  workerTermGraceMs?: number;
  /**
   * POSIX process-table/start-token/signal seams for tests. Any method not
   * supplied keeps the real implementation.
   */
  processTree?: Partial<ProcessTreeOperations>;
}

interface PendingWorkerRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface WorkerRecord {
  id: number;
  process: SessionWorkerProcess;
  label: string;
  sessionId?: string;
  nextRequestId: number;
  pendingRequests: Map<number, PendingWorkerRequest>;
  /** Worker-local `perm_N` → supervisor-global `perm_N`, for remapping. */
  permissionIds: Map<string, string>;
  retiring: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  retirePromise?: Promise<void>;
  /** Process-group reaping after worker exit. */
  cleanupPromise?: Promise<void>;
  /** Latest recorded process tree (pids + start tokens) for this worker. */
  treeSnapshot: ProcessTreeSnapshot;
  /** Serializes tree-table scans so an older result cannot overwrite a newer. */
  treeScanPromise?: Promise<void>;
}

interface PermissionRecord {
  worker: WorkerRecord;
  localId: string;
  sessionId?: string;
}

interface HostedSession {
  result: unknown;
  worker: WorkerRecord;
  sessionId: string;
  created: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function sessionIdOfInitializeResult(result: unknown): string | undefined {
  const value = asRecord(result).sessionId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export class DaemonServer implements JsonRpcHandler {
  private socketPath: string;
  private server: net.Server | undefined;
  private controlBridge: AgentBridge;
  private connections = new Set<JsonRpcConnection>();
  private sockets = new Set<net.Socket>();
  private workers = new Set<WorkerRecord>();
  private workersBySession = new Map<string, WorkerRecord>();
  private permissions = new Map<string, PermissionRecord>();
  private pendingRestores = new Map<string, Promise<void>>();
  private permissionCounter = 0;
  private workerCounter = 0;
  private createWorker: SessionWorkerFactory;
  private workerShutdownTimeoutMs: number;
  private workerTermGraceMs: number;
  private processTree: ProcessTreeOperations;
  private cleanupTasks = new Set<Promise<void>>();
  private shuttingDown = false;
  private shutdownWorkPromise: Promise<null> | undefined;
  private shutdownScheduled = false;

  constructor(options: DaemonServerOptions) {
    this.socketPath = options.socketPath;
    this.createWorker =
      options.createWorker ?? spawnSessionWorkerProcess;
    this.workerShutdownTimeoutMs =
      options.workerShutdownTimeoutMs ?? DEFAULT_WORKER_SHUTDOWN_TIMEOUT_MS;
    this.workerTermGraceMs =
      options.workerTermGraceMs ?? DEFAULT_WORKER_TERMINATION_GRACE_MS;
    this.processTree = createProcessTreeOperations(options.processTree);
    this.controlBridge = new AgentBridge({
      ...options.bridgeOptions,
      daemonInfo:
        options.daemonInfo ??
        options.bridgeOptions?.daemonInfo ??
        readDaemonIdentity(),
      // Supervisor-level notifications (e.g. process-level host notices) go to
      // every attached client; a fully detached daemon has none and the write
      // is dropped silently (attach snapshots re-sync state on reconnect).
      emit: (method, params, sessionId) => {
        this.broadcast(method, params, sessionId);
      },
    });
    this.server = net.createServer((socket) => {
      const conn = new JsonRpcConnection(socket, socket, this);
      this.connections.add(conn);
      this.sockets.add(socket);
      socket.on("error", () => {
        // The client (ssh tunnel) can reset the socket mid-detach; the daemon
        // must keep running — 'close' below cleans up the connection.
      });
      socket.on("close", () => {
        this.connections.delete(conn);
        this.sockets.delete(socket);
      });
      conn.start();
    });
  }

  // ── Client-facing JSON-RPC ────────────────────────────────────

  async handleRequest(
    method: RequestMethod,
    params: unknown,
    sessionId?: string,
  ): Promise<unknown> {
    if (this.shuttingDown && method !== "shutdown") {
      throw new RpcError(INTERNAL_ERROR, "Daemon is shutting down");
    }
    switch (method) {
      case "initialize":
        return (await this.initializeSession(params as InitializeParams)).result;
      case "destroy":
        return this.destroySession(sessionId, params);
      case "listDaemonSessions":
        return this.listDaemonSessions();
      case "listPendingPermissions":
        return this.listPendingPermissions();
      case "updateUserSettings":
        return this.updateUserSettings(params, sessionId);
      case "reloadPlugins":
        return this.reloadPlugins(params, sessionId);
      case "shutdown":
        return this.shutdownSessionsAndExit();
      case "renameSession":
      case "relocateSessionTranscript": {
        const targetSessionId = asRecord(params).sessionId;
        if (typeof targetSessionId === "string") {
          const worker = this.liveWorkerForSession(targetSessionId);
          if (worker) {
            return this.callWorker(
              worker,
              method,
              params,
              targetSessionId,
            );
          }
        }
        return this.controlBridge.handleRequest(method, params, sessionId);
      }
      default: {
        if (sessionId) {
          const worker = this.liveWorkerForSession(sessionId);
          if (worker) {
            return this.callWorker(worker, method, params, sessionId);
          }
        }
        // Global/disk-only requests, and session-scoped requests whose session
        // is not live, are answered by the control bridge (session routes over
        // the socket would fail with its "Session not found" error anyway).
        return this.controlBridge.handleRequest(method, params, sessionId);
      }
    }
  }

  handleNotification(
    method: ClientNotificationMethod,
    params: unknown,
  ): void {
    if (this.shuttingDown) return;
    if (method !== "permissionResponse") return;
    const p = asRecord(params);
    const requestId = p.requestId;
    if (typeof requestId !== "string") return;
    const entry = this.permissions.get(requestId);
    if (!entry) return;
    const { worker, localId, sessionId } = entry;
    this.permissions.delete(requestId);
    worker.permissionIds.delete(localId);
    this.broadcast(
      "permissionResolved",
      { requestId },
      sessionId ?? worker.sessionId,
    );
    if (worker.exited) return;
    const forwarded = { ...p, requestId: localId };
    this.sendToWorker(worker, {
      kind: "notification",
      method: "permissionResponse",
      params: forwarded,
    });
  }

  // ── Session lifecycle ─────────────────────────────────────────

  private async initializeSession(
    params: InitializeParams,
  ): Promise<HostedSession> {
    const restoreSessionId = params.restoreSessionId;
    if (!restoreSessionId) {
      return this.spawnAndInitialize(params, undefined);
    }

    // Serialize concurrent restores of the same session id: the first caller
    // becomes the leader and spawns the worker, followers wait for it and then
    // re-attach to the live session instead of spawning a second agent.
    for (;;) {
      const pending = this.pendingRestores.get(restoreSessionId);
      if (!pending) break;
      await pending;
    }

    const existing = this.liveWorkerForSession(restoreSessionId);
    if (existing) {
      const result = await this.callWorker(
        existing,
        "initialize",
        params,
        restoreSessionId,
      );
      this.bindWorkerSession(
        existing,
        sessionIdOfInitializeResult(result) ?? restoreSessionId,
      );
      return {
        result,
        worker: existing,
        sessionId: existing.sessionId ?? restoreSessionId,
        created: false,
      };
    }

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pendingRestores.set(restoreSessionId, gate);
    try {
      return await this.spawnAndInitialize(params, restoreSessionId);
    } finally {
      if (this.pendingRestores.get(restoreSessionId) === gate) {
        this.pendingRestores.delete(restoreSessionId);
      }
      release();
    }
  }

  private async spawnAndInitialize(
    params: InitializeParams,
    restoreSessionId: string | undefined,
  ): Promise<HostedSession> {
    const worker = this.spawnWorker({
      socketPath: this.socketPath,
      ...(restoreSessionId ? { restoreSessionId } : {}),
    });
    try {
      const result = await this.callWorker(worker, "initialize", params);
      const sessionId = sessionIdOfInitializeResult(result);
      if (!sessionId) {
        throw new RpcError(
          INTERNAL_ERROR,
          "initialize response did not include a sessionId",
        );
      }
      this.bindWorkerSession(worker, sessionId);
      return { result, worker, sessionId, created: true };
    } catch (error) {
      this.detachWorkerSession(worker);
      void this.retireWorker(worker, { waitForBackgroundWork: false });
      throw error;
    }
  }

  private async destroySession(
    sessionId: string | undefined,
    params: unknown,
  ): Promise<unknown> {
    if (sessionId) {
      const worker = this.liveWorkerForSession(sessionId);
      if (worker) {
        const result = await this.callWorker(
          worker,
          "destroy",
          params,
          sessionId,
        );
        this.detachWorkerSession(worker);
        this.clearWorkerPermissions(worker);
        // The destroy reply must not wait for background worktree removal;
        // retiring with waitForBackgroundWork keeps the worker alive until it
        // settles (see AgentBridge.waitForPendingBackgroundWork).
        void this.retireWorker(worker, { waitForBackgroundWork: true });
        return result;
      }
    }
    return this.controlBridge.handleRequest("destroy", params, sessionId);
  }

  /**
   * Handle the `shutdown` RPC: retire every worker (destroy + flush
   * transcripts) and wait for their cleanup tasks, then return `null` so the
   * connection can flush the JSON-RPC reply. The actual socket/process teardown
   * happens in `onRequestAnswered`, after the reply is on the wire.
   *
   * Concurrent/repeated shutdown requests share the same work and never
   * re-enter retirement; requests other than shutdown are rejected while this
   * drain is in progress.
   */
  private shutdownSessionsAndExit(): Promise<null> {
    this.shuttingDown = true;
    if (!this.shutdownWorkPromise) {
      this.shutdownWorkPromise = (async () => {
        const workers = [...this.workers];
        await Promise.all(
          workers.map((worker) =>
            this.retireWorker(worker, { waitForBackgroundWork: true }),
          ),
        );
        await this.waitForWorkerCleanups();
        return null;
      })();
    }
    return this.shutdownWorkPromise;
  }

  /**
   * JsonRpcConnection calls this only after the response for `shutdown` was
   * flushed to its socket. Defer one turn so the client's read side is not
   * raced by `process.exit`, then tear down sockets/listener and exit.
   */
  onRequestAnswered(method: RequestMethod): void {
    if (
      method !== "shutdown" ||
      !this.shuttingDown ||
      this.shutdownScheduled
    ) {
      return;
    }
    this.shutdownScheduled = true;
    setImmediate(() => {
      this.shutdown();
    });
  }

  // ── Worker aggregates / global methods ────────────────────────

  private async listDaemonSessions(): Promise<{
    sessions: unknown[];
  }> {
    const sessions: unknown[] = [];
    for (const worker of this.activeWorkers()) {
      try {
        const result = await this.callWorker(
          worker,
          "listDaemonSessions",
          {},
        );
        const list = asRecord(result).sessions;
        if (Array.isArray(list)) sessions.push(...list);
      } catch {
        // Worker exited or failed mid-call: skip its slice of the listing.
      }
    }
    return { sessions };
  }

  private async listPendingPermissions(): Promise<{
    requests: unknown[];
  }> {
    const requests: unknown[] = [];
    for (const worker of this.activeWorkers()) {
      try {
        const result = await this.callWorker(
          worker,
          "listPendingPermissions",
          {},
        );
        const list = asRecord(result).requests;
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          const record = asRecord(item);
          const localId = record.requestId;
          if (typeof localId !== "string") {
            requests.push(item);
            continue;
          }
          const permissionSessionId =
            typeof record.sessionId === "string"
              ? record.sessionId
              : worker.sessionId;
          const globalId = this.ensurePermissionMapping(
            worker,
            localId,
            permissionSessionId,
          );
          requests.push({ ...record, requestId: globalId });
        }
      } catch {
        // Worker exited or failed mid-call: skip its slice.
      }
    }
    return { requests };
  }

  private async updateUserSettings(
    params: unknown,
    sessionId: string | undefined,
  ): Promise<unknown> {
    const result = await this.controlBridge.handleRequest(
      "updateUserSettings",
      params,
      sessionId,
    );
    const patch = asRecord(params);
    const hasValues = Object.values(patch).some(
      (value) => value !== undefined,
    );
    if (hasValues) {
      // The settings file is written once (control bridge); every session worker
      // reloads its live configuration before the save reply lands, preserving
      // the "save ⇒ next turn effective" contract across worker processes.
      await Promise.all(
        this.activeWorkers().map((worker) =>
          this.callWorker(worker, "internal:reloadConfiguration", undefined),
        ),
      );
    }
    return result;
  }

  /**
   * The supervisor's on-demand runtime dependency install finished (or failed
   * and entered cooldown): tell live workers to drop any memoised "not
   * installed" probes so their next tool call re-resolves from the shared
   * cliHome node_modules. New workers resolve against disk directly.
   */
  resetRuntimeDepsCaches(): void {
    for (const worker of this.activeWorkers()) {
      void this.callWorker(
        worker,
        "internal:resetRuntimeDeps",
        undefined,
      ).catch(() => {});
    }
  }

  private async reloadPlugins(
    params: unknown,
    sessionId: string | undefined,
  ): Promise<unknown> {
    const workers = this.activeWorkers();
    if (workers.length === 0) {
      return this.controlBridge.handleRequest("reloadPlugins", params, sessionId);
    }
    const results = await Promise.all(
      workers.map((worker) =>
        this.callWorker(worker, "internal:reloadPlugins", undefined),
      ),
    );
    return results[0] ?? { plugins: [], failures: [] };
  }

  // ── Worker registry, calls and permissions ────────────────────

  private spawnWorker(options: SessionWorkerSpawnOptions): WorkerRecord {
    const id = ++this.workerCounter;
    const process = this.createWorker(options);
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const worker: WorkerRecord = {
      id,
      process,
      label: `worker-${id}`,
      nextRequestId: 0,
      pendingRequests: new Map(),
      permissionIds: new Map(),
      retiring: false,
      exited: false,
      exitPromise,
      resolveExit,
      treeSnapshot: createProcessTreeSnapshot(
        process.pid ?? -1,
        process.startToken,
      ),
    };
    this.workers.add(worker);
    process.onMessage((message) => {
      this.handleWorkerMessage(worker, message);
    });
    process.onExit((event) => {
      this.handleWorkerExit(worker, event);
    });
    return worker;
  }

  private activeWorkers(): WorkerRecord[] {
    return [...this.workers].filter(
      (worker) => !worker.exited && !worker.retiring,
    );
  }

  private liveWorkerForSession(sessionId: string): WorkerRecord | undefined {
    const worker = this.workersBySession.get(sessionId);
    if (!worker || worker.exited || worker.retiring) return undefined;
    return worker;
  }

  private bindWorkerSession(worker: WorkerRecord, sessionId: string): void {
    if (
      worker.sessionId &&
      worker.sessionId !== sessionId &&
      this.workersBySession.get(worker.sessionId) === worker
    ) {
      this.workersBySession.delete(worker.sessionId);
    }
    worker.sessionId = sessionId;
    this.workersBySession.set(sessionId, worker);
    for (const permission of this.permissions.values()) {
      if (permission.worker === worker) permission.sessionId = sessionId;
    }
  }

  private detachWorkerSession(worker: WorkerRecord): void {
    for (const [sessionId, mapped] of this.workersBySession) {
      if (mapped === worker) this.workersBySession.delete(sessionId);
    }
  }

  private callWorker(
    worker: WorkerRecord,
    method: RequestMethod | InternalWorkerMethod,
    params: unknown,
    sessionId?: string,
  ): Promise<unknown> {
    if (worker.exited) {
      return Promise.reject(
        new RpcError(
          INTERNAL_ERROR,
          `Session worker ${worker.label} is not running`,
        ),
      );
    }
    const id = worker.nextRequestId++;
    return new Promise((resolve, reject) => {
      worker.pendingRequests.set(id, { resolve, reject });
      const message: SessionWorkerRequestMessage = {
        kind: "request",
        id,
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      };
      const sent = this.sendToWorker(worker, message);
      if (!sent) {
        worker.pendingRequests.delete(id);
        reject(
          new RpcError(
            INTERNAL_ERROR,
            `Failed to send ${method} to session worker ${worker.label}`,
          ),
        );
      }
    });
  }

  private sendToWorker(
    worker: WorkerRecord,
    message: SupervisorToWorkerMessage,
  ): boolean {
    try {
      return worker.process.send(message);
    } catch {
      return false;
    }
  }

  private handleWorkerMessage(
    worker: WorkerRecord,
    message: WorkerToSupervisorMessage,
  ): void {
    if (!message || typeof message !== "object") return;
    switch (message.kind) {
      case "response":
        this.handleWorkerResponse(worker, message);
        return;
      case "event":
        this.handleWorkerEvent(worker, message);
        return;
      case "call":
        this.handleWorkerCall(worker, message);
        return;
      default:
        return;
    }
  }

  private handleWorkerResponse(
    worker: WorkerRecord,
    message: SessionWorkerResponseMessage,
  ): void {
    const pending = worker.pendingRequests.get(message.id);
    if (!pending) return;
    worker.pendingRequests.delete(message.id);
    if (message.error) {
      pending.reject(deserializeWorkerError(message.error));
      return;
    }
    pending.resolve(message.result);
  }

  private handleWorkerEvent(
    worker: WorkerRecord,
    message: SessionWorkerEventMessage,
  ): void {
    switch (message.method) {
      case "permissionRequest": {
        const params = asRecord(message.params);
        const localId = params.requestId;
        if (typeof localId !== "string") {
          this.broadcast(
            message.method,
            message.params,
            message.sessionId,
          );
          return;
        }
        const permissionSessionId = message.sessionId ?? worker.sessionId;
        const globalId = this.ensurePermissionMapping(
          worker,
          localId,
          permissionSessionId,
        );
        this.broadcast(
          "permissionRequest",
          { ...params, requestId: globalId },
          permissionSessionId,
        );
        return;
      }
      case "permissionResolved": {
        const params = asRecord(message.params);
        const localId = params.requestId;
        if (typeof localId !== "string") {
          this.broadcast(
            message.method,
            message.params,
            message.sessionId,
          );
          return;
        }
        const globalId = worker.permissionIds.get(localId);
        if (!globalId) return;
        worker.permissionIds.delete(localId);
        const entry = this.permissions.get(globalId);
        this.permissions.delete(globalId);
        this.broadcast(
          "permissionResolved",
          { ...params, requestId: globalId },
          message.sessionId ?? entry?.sessionId ?? worker.sessionId,
        );
        return;
      }
      case "sessionIdChange": {
        const params = asRecord(message.params);
        const newSessionId = params.sessionId;
        if (typeof newSessionId === "string") {
          this.bindWorkerSession(worker, newSessionId);
        }
        this.broadcast(
          "sessionIdChange",
          message.params,
          message.sessionId,
        );
        return;
      }
      default:
        this.broadcast(message.method, message.params, message.sessionId);
    }
  }

  private handleWorkerCall(
    worker: WorkerRecord,
    message: SessionWorkerCallMessage,
  ): void {
    if (message.method !== "internal:hostForkedSession") {
      this.respondToWorker(worker, message.id, undefined, {
        code: -32601,
        message: `Method not found: ${String(message.method)}`,
      });
      return;
    }
    void this.hostForkedSession(worker, message);
  }

  private async hostForkedSession(
    caller: WorkerRecord,
    message: SessionWorkerCallMessage,
  ): Promise<void> {
    const params = asRecord(message.params);
    const initialize = params.initialize;
    if (!initialize || typeof initialize !== "object") {
      this.respondToWorker(caller, message.id, undefined, {
        code: INVALID_PARAMS,
        message: "internal:hostForkedSession requires initialize params",
      });
      return;
    }
    let hosted: HostedSession | undefined;
    try {
      const callParams = params as unknown as HostForkedSessionCallParams;
      hosted = await this.initializeSession(callParams.initialize);
      if (callParams.systemReminder) {
        await this.callWorker(
          hosted.worker,
          "internal:addSystemReminder",
          {
            sessionId: hosted.sessionId,
            reminder: callParams.systemReminder,
          },
          hosted.sessionId,
        );
      }
      this.respondToWorker(caller, message.id, null);
    } catch (error) {
      if (hosted?.created) {
        try {
          await this.callWorker(hosted.worker, "destroy", {}, hosted.sessionId);
        } catch {
          // Best-effort rollback: the new worker is retired below either way.
        }
        this.detachWorkerSession(hosted.worker);
        this.clearWorkerPermissions(hosted.worker);
        void this.retireWorker(hosted.worker, {
          waitForBackgroundWork: false,
        });
      }
      this.respondToWorker(
        caller,
        message.id,
        undefined,
        serializeWorkerError(error),
      );
    }
  }

  private respondToWorker(
    worker: WorkerRecord,
    id: number,
    result?: unknown,
    error?: { code: number; message: string },
  ): void {
    if (worker.exited) return;
    const message: SessionWorkerResponseMessage = error
      ? { kind: "response", id, error }
      : { kind: "response", id, result: result ?? null };
    this.sendToWorker(worker, message);
  }

  private ensurePermissionMapping(
    worker: WorkerRecord,
    localId: string,
    sessionId: string | undefined,
  ): string {
    const existing = worker.permissionIds.get(localId);
    if (existing) {
      const entry = this.permissions.get(existing);
      if (entry && entry.sessionId === undefined && sessionId) {
        entry.sessionId = sessionId;
      }
      return existing;
    }
    const globalId = `perm_${++this.permissionCounter}`;
    worker.permissionIds.set(localId, globalId);
    this.permissions.set(globalId, {
      worker,
      localId,
      sessionId,
    });
    return globalId;
  }

  private clearWorkerPermissions(worker: WorkerRecord): void {
    for (const [localId, globalId] of [...worker.permissionIds]) {
      worker.permissionIds.delete(localId);
      const entry = this.permissions.get(globalId);
      this.permissions.delete(globalId);
      this.broadcast(
        "permissionResolved",
        { requestId: globalId },
        entry?.sessionId ?? worker.sessionId,
      );
    }
  }

  // ── Worker exit / retirement ──────────────────────────────────

  private handleWorkerExit(
    worker: WorkerRecord,
    event: SessionWorkerExitEvent,
  ): void {
    if (worker.exited) return;
    worker.exited = true;
    this.workers.delete(worker);
    this.detachWorkerSession(worker);

    const detail = event.error
      ? event.error
      : `code=${event.code ?? "null"}${event.signal ? `, signal=${event.signal}` : ""}`;
    const prefix = worker.sessionId
      ? `Session ${worker.sessionId} is no longer available: `
      : "";
    const reason = worker.retiring
      ? `${prefix}session worker ${worker.label} exited during shutdown (${detail})`
      : `${prefix}session worker ${worker.label} exited unexpectedly (${detail})`;
    const rejection = new RpcError(INTERNAL_ERROR, reason);
    for (const pending of worker.pendingRequests.values()) {
      pending.reject(rejection);
    }
    worker.pendingRequests.clear();
    this.clearWorkerPermissions(worker);
    // Cleanup starts before exitPromise resolves so retireWorker/stop await it.
    void this.startWorkerExitCleanup(worker);
    worker.resolveExit();
  }

  private retireWorker(
    worker: WorkerRecord,
    options: { waitForBackgroundWork: boolean },
  ): Promise<void> {
    if (worker.exited) {
      return worker.cleanupPromise ?? Promise.resolve();
    }
    if (worker.retirePromise) return worker.retirePromise;
    worker.retiring = true;
    this.detachWorkerSession(worker);
    this.clearWorkerPermissions(worker);
    const timeoutMs = this.workerShutdownTimeoutMs;
    const task = (async () => {
      // Snapshot while the worker is still alive so a graceful shutdown or an
      // escalation still knows about setsid-escaped descendants later.
      if (this.supportsProcessTree(worker)) {
        try {
          await this.captureWorkerTreeSnapshot(worker, "full");
        } catch {
          // Enumeration is best effort.
        }
      }
      try {
        await this.withTimeout(
          this.callWorker(worker, "internal:shutdown", {
            waitForBackgroundWork: options.waitForBackgroundWork,
          }),
          timeoutMs,
          `Session worker ${worker.label} shutdown`,
        );
        await this.withTimeout(
          worker.exitPromise,
          timeoutMs,
          `Session worker ${worker.label} exit`,
        );
      } catch {
        await this.escalateWorkerTermination(worker);
      }
      if (worker.cleanupPromise) {
        try {
          await worker.cleanupPromise;
        } catch {
          // Cleanup is best effort; never block retirement on it.
        }
      }
    })();
    worker.retirePromise = task;
    return task;
  }

  /**
   * Graceful stop failed or timed out: SIGTERM the worker tree (process group
   * plus every token-validated child/descendant), wait the configured grace
   * while re-scanning for new descendants, then SIGKILL whatever is left.
   * Windows keeps its taskkill path in kill()/signal().
   */
  private async escalateWorkerTermination(worker: WorkerRecord): Promise<void> {
    if (worker.exited) return;
    const timeoutMs = this.workerShutdownTimeoutMs;
    if (!this.supportsProcessTree(worker)) {
      // In-process test doubles have no OS process tree to signal gracefully.
      this.forceKillWorker(worker);
      try {
        await this.withTimeout(
          worker.exitPromise,
          timeoutMs,
          `Session worker ${worker.label} kill`,
        );
      } catch {
        // Last resort: do not let a wedged worker block supervisor shutdown.
      }
      return;
    }
    await this.signalWorkerTree(worker, "SIGTERM", "full");
    try {
      await this.waitForWorkerExitWithTreeRescans(
        worker,
        this.workerTermGraceMs,
      );
      return;
    } catch {
      // Still alive after SIGTERM grace → force-kill the tree.
    }
    await this.signalWorkerTree(worker, "SIGKILL", "full");
    try {
      await this.withTimeout(
        worker.exitPromise,
        timeoutMs,
        `Session worker ${worker.label} SIGKILL`,
      );
    } catch {
      // Last resort: do not let a wedged worker block supervisor shutdown.
    }
  }

  /**
   * Wait for the worker to exit during the SIGTERM grace. While waiting,
   * periodically refresh the process tree and SIGTERM newly discovered
   * descendants so children spawned after the first snapshot are not missed.
   */
  private async waitForWorkerExitWithTreeRescans(
    worker: WorkerRecord,
    graceMs: number,
  ): Promise<void> {
    const deadline = Date.now() + graceMs;
    while (!worker.exited && Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const step = Math.min(100, remaining);
      const exited = await Promise.race([
        worker.exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), step);
          timer.unref?.();
        }),
      ]);
      if (exited || worker.exited) return;
      const before = new Set(worker.treeSnapshot.members.keys());
      const snapshot = await this.captureWorkerTreeSnapshot(worker, "full");
      const added = [...snapshot.members.keys()].filter(
        (pid) => !before.has(pid),
      );
      if (added.length > 0) {
        try {
          await signalProcessTreeSnapshot(
            snapshot,
            "SIGTERM",
            this.processTree,
            { onlyPids: added, group: false },
          );
        } catch {
          // Best effort.
        }
      }
    }
    if (worker.exited) return;
    throw new Error(
      `Session worker ${worker.label} still alive after SIGTERM grace`,
    );
  }

  private supportsProcessTree(worker: WorkerRecord): boolean {
    return typeof worker.process.signal === "function";
  }

  /**
   * Send a signal through the token-guarded process-tree snapshot. Falls back
   * to the spawner's kill(-pid)/direct-pid path only when `ps` failed and the
   * snapshot could not produce a safe signal; a token mismatch explicitly
   * forbids that fallback.
   */
  private async signalWorkerTree(
    worker: WorkerRecord,
    signal: SessionWorkerTerminationSignal,
    captureMode: ProcessTreeCaptureMode = "full",
  ): Promise<void> {
    if (this.processTree.platform === "win32") {
      this.signalWorkerProcessFallback(worker, signal);
      return;
    }
    if (!this.supportsProcessTree(worker)) {
      if (signal === "SIGKILL") this.forceKillWorker(worker);
      return;
    }
    const snapshot = await this.captureWorkerTreeSnapshot(
      worker,
      captureMode,
    );
    const result = await signalProcessTreeSnapshot(
      snapshot,
      signal,
      this.processTree,
    );
    if (
      result.psFailed &&
      !result.leaderTokenMismatch &&
      !result.groupSignaled &&
      result.signaledPids.length === 0
    ) {
      this.signalWorkerProcessFallback(worker, signal);
    }
  }

  private signalWorkerProcessFallback(
    worker: WorkerRecord,
    signal: SessionWorkerTerminationSignal,
  ): void {
    const signalFn = worker.process.signal;
    if (typeof signalFn !== "function") return;
    try {
      signalFn.call(worker.process, signal);
    } catch {
      // Process tree already gone.
    }
  }

  private forceKillWorker(worker: WorkerRecord): void {
    if (worker.exited) return;
    try {
      worker.process.kill();
    } catch {
      // Already gone.
    }
  }

  private captureWorkerTreeSnapshot(
    worker: WorkerRecord,
    mode: ProcessTreeCaptureMode,
  ): Promise<ProcessTreeSnapshot> {
    if (!this.supportsProcessTree(worker)) {
      return Promise.resolve(worker.treeSnapshot);
    }
    if (this.processTree.platform === "win32") {
      return Promise.resolve(worker.treeSnapshot);
    }
    const previous = worker.treeScanPromise ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          const next = await captureProcessTreeSnapshot(
            worker.treeSnapshot,
            this.processTree,
            { mode },
          );
          worker.treeSnapshot = next;
          return next;
        } catch {
          return worker.treeSnapshot;
        }
      });
    worker.treeScanPromise = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /**
   * Supervisor-side fallback cleanup after a worker exits (normal, crash or
   * SIGKILL): reap any leftover child processes in the worker's process group
   * (SIGTERM → grace → SIGKILL), including bridge processes reparented to
   * pid 1 after the worker leader died.
   */
  private startWorkerExitCleanup(worker: WorkerRecord): Promise<void> {
    if (worker.cleanupPromise) return worker.cleanupPromise;
    const task = this.cleanupExitedWorker(worker);
    worker.cleanupPromise = task;
    this.cleanupTasks.add(task);
    void task.then(
      () => this.cleanupTasks.delete(task),
      () => this.cleanupTasks.delete(task),
    );
    return task;
  }

  private async cleanupExitedWorker(worker: WorkerRecord): Promise<void> {
    await this.reapWorkerTreeAfterExit(worker);
  }

  private async reapWorkerTreeAfterExit(worker: WorkerRecord): Promise<void> {
    if (!this.supportsProcessTree(worker)) return;
    if (this.processTree.platform === "win32") {
      // Windows: taskkill /T /F is the tree-kill path (see spawner kill()).
      try {
        worker.process.kill();
      } catch {
        // Already gone.
      }
      return;
    }
    // The leader has exited, so the ppid tree may already be reparented to
    // pid 1. Capture same-pgid members and merge them with the snapshot
    // recorded while the worker was alive; every recorded pid is then
    // token-checked before any signal is sent.
    const snapshot = await this.captureWorkerTreeSnapshot(worker, "group");
    const termResult = await signalProcessTreeSnapshot(
      snapshot,
      "SIGTERM",
      this.processTree,
    );
    if (
      termResult.psFailed &&
      !termResult.leaderTokenMismatch &&
      !termResult.groupSignaled &&
      termResult.signaledPids.length === 0
    ) {
      this.signalWorkerProcessFallback(worker, "SIGTERM");
    }
    const isAlive = async (): Promise<boolean> => {
      if (await isTrackedProcessTreeAlive(worker.treeSnapshot, this.processTree)) {
        return true;
      }
      // If the original leader pid was reused, do not probe/kill that pid's
      // group through the spawner fallback either.
      if (worker.treeSnapshot.leaderTokenMismatch) return false;
      const probe = worker.process.isProcessTreeAlive;
      if (typeof probe !== "function") return false;
      try {
        return probe.call(worker.process);
      } catch {
        return false;
      }
    };
    if (!(await isAlive())) return;
    const deadline = Date.now() + this.workerTermGraceMs;
    while ((await isAlive()) && Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(50, remaining));
      });
    }
    const fresh = await this.captureWorkerTreeSnapshot(worker, "group");
    const killResult = await signalProcessTreeSnapshot(
      fresh,
      "SIGKILL",
      this.processTree,
    );
    if (
      killResult.psFailed &&
      !killResult.leaderTokenMismatch &&
      !killResult.groupSignaled &&
      killResult.signaledPids.length === 0
    ) {
      this.signalWorkerProcessFallback(worker, "SIGKILL");
    }
  }

  private async waitForWorkerCleanups(): Promise<void> {
    while (this.cleanupTasks.size > 0) {
      await Promise.all(
        [...this.cleanupTasks].map((task) => task.catch(() => undefined)),
      );
    }
  }

  private withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  // ── Transport ─────────────────────────────────────────────────

  private broadcast(
    method: ServerNotificationMethod,
    params?: unknown,
    sessionId?: string,
  ): void {
    for (const conn of this.connections) {
      conn.sendNotification(method, params, sessionId);
    }
  }

  /**
   * Listen on the socket path. Rejects when a live daemon already holds it. A
   * stale socket file left by a crashed daemon would otherwise block the
   * restart with EADDRINUSE, so it is cleaned up first: non-socket files are
   * unlinked outright; socket files are probe-connected — ECONNREFUSED means
   * no listener (stale → unlink and listen), anything else means a live
   * daemon owns the path (reject).
   *
   * A Windows named pipe has no file to go stale: it disappears with its
   * listener, so the probe/unlink pass is skipped and a name already in use
   * surfaces as EADDRINUSE from `listen` (translated in `listen`).
   */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = this.server;
      if (!server) return resolve();
      if (!isWindowsPipeName(this.socketPath)) {
        try {
          const st = fs.statSync(this.socketPath);
          if (st.isSocket()) {
            const probe = net.connect(this.socketPath);
            probe.once("connect", () => {
              probe.destroy();
              reject(
                new Error(
                  `Another lewis daemon is already listening on ${this.socketPath}`,
                ),
              );
            });
            probe.once("error", (err: NodeJS.ErrnoException) => {
              probe.destroy();
              if (err.code === "ECONNREFUSED") {
                fs.unlinkSync(this.socketPath);
                this.listen(server, resolve, reject);
              } else {
                reject(err);
              }
            });
            return;
          }
          fs.unlinkSync(this.socketPath);
        } catch {
          // ENOENT — no stale socket, listen directly.
        }
      }
      this.listen(server, resolve, reject);
    });
  }

  private listen(
    server: net.Server,
    resolve: () => void,
    reject: (err: Error) => void,
  ): void {
    const onError = (err: NodeJS.ErrnoException) =>
      reject(describeListenError(this.socketPath, err));
    server.once("error", onError);
    server.listen(this.socketPath, () => {
      server.removeListener("error", onError);
      resolve();
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    }
    this.sockets.clear();
    const closePromise = server
      ? new Promise<void>((resolve) => {
          server.close(() => resolve());
        })
      : Promise.resolve();
    const retirePromise = Promise.all(
      [...this.workers].map((worker) =>
        this.retireWorker(worker, { waitForBackgroundWork: false }),
      ),
    ).then(() => undefined);
    await Promise.all([closePromise, retirePromise]);
    await this.waitForWorkerCleanups();
  }

  /**
   * Graceful process exit for the `shutdown` RPC (`lewis daemon stop`/restart).
   * Every worker has already retired (each session destroyed, transcripts
   * flushed); here we drop all client sockets, close the listener, remove the
   * socket file, then exit. The exit is guarded so a test process that mocks
   * process.exit (throwing or no-op) still observes the teardown.
   */
  private shutdown(): void {
    // Called only after the `shutdown` JSON-RPC reply has been flushed (see
    // onRequestAnswered). End sockets gracefully rather than destroying them so
    // the reply is never reset; process.exit finishes the teardown.
    for (const socket of this.sockets) {
      try {
        socket.end();
      } catch {
        // Already closed.
      }
    }
    this.server?.close();
    this.server = undefined;
    // A pipe name disappears with its listener; only a file socket needs unlinking.
    if (!isWindowsPipeName(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // Already gone — a stale file is probed/unlinked on next start.
      }
    }
    try {
      process.exit(0);
    } catch {
      // process.exit is mocked in tests — the teardown above is the effect;
      // stop() destroys any sockets left open after the mocked exit.
    }
  }
}

/**
 * Default worker spawner: re-exec the current CLI entry with
 * `--session-worker` over a Node IPC channel.
 *
 * POSIX: the worker is spawned detached, making it a session/process-group
 * leader; `signal()`/`kill()` signal the whole group (`-pid`) with a direct
 * pid fallback so tool subprocesses and sandbox bridges the session started are
 * not orphaned with the worker — even when the leader is already gone and they
 * were reparented to pid 1 (they remain in the original process group).
 * `isProcessTreeAlive()` probes the group so the supervisor's reaper can wait
 * a grace period before escalating SIGTERM to SIGKILL. Processes that call
 * `setsid` themselves escape this group.
 *
 * Windows: there are no process groups/Job Objects here; force-kill and exit
 * cleanup run `taskkill /pid <pid> /T /F` to walk the child tree, with
 * `child.kill()` as fallback. A process tree that escapes the parent
 * relationship (or a `taskkill` failure) can outlive the worker — a Job
 * Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` would be needed to close
 * that gap.
 */
export function spawnSessionWorkerProcess(
  options: SessionWorkerSpawnOptions,
): SessionWorkerProcess {
  const entry = process.argv[1];
  if (!entry) {
    throw new Error("Cannot start session worker: unknown CLI entry path");
  }
  // The daemon always runs on the managed Node.js runtime (see
  // daemon/runtime.ts), so re-executing `process.execPath` with its own entry
  // keeps the worker on that same node and CLI copy.
  const child = spawnHidden(process.execPath, [entry, "--session-worker"], {
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      // Diagnostics for the child process; the worker gets its state over IPC.
      LEWIS_SESSION_WORKER_SOCKET: options.socketPath,
      ...(options.restoreSessionId
        ? { LEWIS_SESSION_WORKER_RESTORE_SESSION_ID: options.restoreSessionId }
        : {}),
    },
    windowsHide: true,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const workerPid = child.pid;
  // Capture the start token immediately so the supervisor can tell later
  // whether a recycled pid still belongs to this worker before signalling it.
  const workerStartToken =
    workerPid !== undefined && process.platform !== "win32"
      ? readProcessStartTokenSync(workerPid)
      : undefined;
  let exitListener: ((event: SessionWorkerExitEvent) => void) | undefined;
  let pendingExit: SessionWorkerExitEvent | undefined;
  let exitEmitted = false;
  const emitExit = (event: SessionWorkerExitEvent) => {
    if (exitEmitted) return;
    exitEmitted = true;
    if (exitListener) {
      exitListener(event);
    } else {
      pendingExit = event;
    }
  };
  child.once("error", (error) => {
    emitExit({ code: null, signal: null, error: error.message });
  });
  child.once("exit", (code, signal) => {
    emitExit({ code, signal });
  });

  const forceTaskkill = (): void => {
    if (workerPid !== undefined) {
      const killer = spawnHidden(
        "taskkill",
        ["/pid", String(workerPid), "/T", "/F"],
        { windowsHide: true, stdio: "ignore" },
      );
      killer.on("error", () => {});
    }
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  };

  const signalPosixTree = (signal: "SIGTERM" | "SIGKILL"): void => {
    if (workerPid !== undefined && workerPid > 0) {
      try {
        // The detached worker is its group leader; the negative pid reaches
        // tool subprocesses/bridges even after the leader exits and they are
        // reparented to pid 1.
        process.kill(-workerPid, signal);
        return;
      } catch {
        // Fall through to the direct pid (group may never have been created).
      }
      try {
        process.kill(workerPid, signal);
        return;
      } catch {
        // Already gone.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  };

  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };

  return {
    get pid() {
      return child.pid ?? workerPid;
    },
    get startToken() {
      return workerStartToken;
    },
    send(message, onSent) {
      if (!child.connected) return false;
      try {
        return child.send(message, () => {
          onSent?.();
        });
      } catch {
        return false;
      }
    },
    onMessage(listener) {
      child.on("message", (message) => {
        listener(message as WorkerToSupervisorMessage);
      });
    },
    onExit(listener) {
      if (pendingExit) {
        const event = pendingExit;
        pendingExit = undefined;
        listener(event);
        return;
      }
      exitListener = listener;
    },
    signal(signal) {
      if (process.platform === "win32") {
        // Windows has no graceful process-group signal; force-kill uses the
        // taskkill /T /F path. A SIGTERM escalation is a no-op so we never
        // terminate the leader without its tree before taskkill can walk it.
        if (signal === "SIGKILL") forceTaskkill();
        return;
      }
      signalPosixTree(signal);
    },
    kill() {
      if (process.platform === "win32") {
        forceTaskkill();
        return;
      }
      signalPosixTree("SIGKILL");
    },
    isProcessTreeAlive() {
      if (workerPid === undefined || workerPid <= 0) return false;
      if (process.platform !== "win32") {
        try {
          process.kill(-workerPid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
        }
      }
      return isPidAlive(workerPid);
    },
  };
}
