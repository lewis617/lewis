/**
 * Session worker host — the child-process side of the daemon supervisor.
 *
 * One worker hosts exactly one active session (one AgentBridge with one Agent),
 * so process-global state in the SDK / sandbox-runtime belongs to that session
 * alone and a crash takes down only that session. The supervisor does the
 * routing, aggregation and permission-id remapping (see `daemonServer.ts`).
 *
 * Lifecycle:
 * - Supervisor requests arrive as `kind: "request"` messages; responses echo
 *   the request id. `internal:*` methods are handled here, everything else is
 *   delegated to the bridge (`handleRequest`).
 * - `internal:shutdown` destroys all sessions (transcript flush) and, when
 *   asked, waits for background work (worktree removal) before exiting.
 * - If the supervisor disappears (IPC `disconnect`), the worker runs the same
 *   cleanup and exits on its own, so a killed/crashed supervisor does not leave
 *   worker processes behind. The cleanup is bounded by
 *   `disconnectShutdownTimeoutMs`, after which it exits anyway.
 * - SIGTERM/SIGINT from the supervisor (retire escalation) run the same
 *   best-effort destroyAll cleanup with a short forced-exit timer. srt installs
 *   its own SIGTERM/SIGINT listeners that clean up but do not exit, so the
 *   worker must explicitly finish the process itself.
 */

import { AgentBridge, type AgentBridgeOptions } from "./agentBridge.js";
import type { ClientNotificationMethod, RequestMethod } from "./protocol.js";
import { resetImageProcessor } from "../core/utils/imageProcessor.js";
import { resetRipgrep } from "../core/utils/ripgrep.js";
import { resetSearchTools } from "../core/utils/searchTools.js";
import { resetSandboxRuntime } from "../core/utils/sandboxRuntime.js";
import {
  type SessionWorkerMessage,
  type SessionWorkerRequestMessage,
  type SessionWorkerResponseMessage,
  type SupervisorToWorkerMessage,
  type WorkerAddSystemReminderParams,
  type WorkerShutdownParams,
  type WorkerToSupervisorMessage,
  deserializeWorkerError,
  serializeWorkerError,
} from "./sessionWorkerProtocol.js";

const DEFAULT_DISCONNECT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_SIGNAL_SHUTDOWN_TIMEOUT_MS = 1_000;

/** The transport a SessionWorkerHost runs over (process IPC, or a test pair). */
export interface WorkerChannel {
  send(message: WorkerToSupervisorMessage, onSent?: () => void): boolean;
  onMessage(listener: (message: SupervisorToWorkerMessage) => void): void;
  onDisconnect(listener: () => void): void;
}

export interface SessionWorkerHostOptions {
  channel: WorkerChannel;
  /** Test seam: use an already-built bridge instead of constructing one. */
  bridge?: AgentBridge;
  /** Forwarded to the constructed bridge (emit/host hooks are wired here). */
  bridgeOptions?: Omit<
    AgentBridgeOptions,
    "emit" | "hostForkedSession" | "onShutdownRequest"
  >;
  /** Called once when the worker should terminate. Production: process.exit. */
  exit: (code: number) => void;
  /** How long a disconnect cleanup may take before the worker forces exit. */
  disconnectShutdownTimeoutMs?: number;
  /** How long a SIGTERM/SIGINT cleanup may take before the worker forces exit. */
  signalShutdownTimeoutMs?: number;
}

/** Build the channel over the Node parent/child IPC channel (`process.send`). */
export function createProcessWorkerChannel(): WorkerChannel {
  if (typeof process.send !== "function") {
    throw new Error(
      "Session worker requires an IPC channel (start it via the daemon supervisor)",
    );
  }
  return {
    send(message, onSent) {
      if (typeof process.send !== "function") return false;
      try {
        return process.send(message, undefined, undefined, () => {
          onSent?.();
        });
      } catch {
        return false;
      }
    },
    onMessage(listener) {
      process.on("message", (message) => {
        listener(message as SupervisorToWorkerMessage);
      });
    },
    onDisconnect(listener) {
      process.once("disconnect", listener);
    },
  };
}

export class SessionWorkerHost {
  private bridge: AgentBridge;
  private channel: WorkerChannel;
  private exit: (code: number) => void;
  private disconnectShutdownTimeoutMs: number;
  private signalShutdownTimeoutMs: number;
  private callCounter = 0;
  private pendingCalls = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private destroyAllPromise: Promise<void> | undefined;
  private finished = false;
  private disconnected = false;
  private signalShuttingDown = false;

  constructor(options: SessionWorkerHostOptions) {
    this.channel = options.channel;
    this.exit = options.exit;
    this.disconnectShutdownTimeoutMs =
      options.disconnectShutdownTimeoutMs ??
      DEFAULT_DISCONNECT_SHUTDOWN_TIMEOUT_MS;
    this.signalShutdownTimeoutMs =
      options.signalShutdownTimeoutMs ??
      DEFAULT_SIGNAL_SHUTDOWN_TIMEOUT_MS;
    this.bridge =
      options.bridge ??
      new AgentBridge({
        ...options.bridgeOptions,
        emit: (method, params, sessionId) => {
          this.channel.send({ kind: "event", method, params, sessionId });
        },
        hostForkedSession: (request) =>
          this.callSupervisor("internal:hostForkedSession", request).then(
            () => undefined,
          ),
      });
    this.channel.onMessage((message) => {
      void this.handleMessage(message).catch((error: unknown) => {
        process.stderr.write(
          `[session-worker] message handling failed: ${(error as Error).message}\n`,
        );
      });
    });
    this.channel.onDisconnect(() => {
      void this.handleDisconnect();
    });
  }

  private async handleMessage(message: SessionWorkerMessage): Promise<void> {
    if (!message || typeof message !== "object") return;
    switch (message.kind) {
      case "request":
        await this.handleRequest(message);
        return;
      case "notification":
        try {
          this.bridge.handleNotification(
            message.method as ClientNotificationMethod,
            message.params,
          );
        } catch (error) {
          process.stderr.write(
            `[session-worker] notification handling failed: ${(error as Error).message}\n`,
          );
        }
        return;
      case "response":
        this.handleCallResponse(message);
        return;
      default:
        return;
    }
  }

  private async handleRequest(
    message: SessionWorkerRequestMessage,
  ): Promise<void> {
    if (message.method === "internal:shutdown") {
      const params = (message.params ?? {}) as WorkerShutdownParams;
      await this.shutdownWork(params.waitForBackgroundWork === true);
      const sent = this.channel.send(
        { kind: "response", id: message.id, result: null },
        () => this.finish(0),
      );
      if (!sent) this.finish(0);
      return;
    }
    try {
      const result = await this.dispatchRequest(message);
      this.channel.send({
        kind: "response",
        id: message.id,
        result: result ?? null,
      });
    } catch (error) {
      this.channel.send({
        kind: "response",
        id: message.id,
        error: serializeWorkerError(error),
      });
    }
  }

  private async dispatchRequest(
    message: SessionWorkerRequestMessage,
  ): Promise<unknown> {
    switch (message.method) {
      case "internal:addSystemReminder": {
        const params = (message.params ?? {}) as WorkerAddSystemReminderParams;
        this.bridge.addSystemReminderToSession(
          params.sessionId,
          params.reminder,
        );
        return null;
      }
      case "internal:reloadConfiguration":
        await this.bridge.reloadConfigurationForSessions();
        return null;
      case "internal:reloadPlugins":
        return this.bridge.reloadPluginsForSessions();
      case "internal:resetRuntimeDeps":
        // The supervisor installs the shared runtime dependencies into
        // ~/.lewis/cli/node_modules after the socket starts listening; a worker
        // that probed one before the install finished memoised the miss for
        // its whole lifetime (the same-process onInstalled reset does not reach
        // child processes). Clear the memos so the next call re-resolves.
        resetImageProcessor();
        resetRipgrep();
        resetSearchTools();
        resetSandboxRuntime();
        return null;
      case "internal:shutdown":
        // Handled before dispatchRequest (needs to respond then exit).
        return null;
      default:
        return this.bridge.handleRequest(
          message.method as RequestMethod,
          message.params,
          message.sessionId,
        );
    }
  }

  private handleCallResponse(message: SessionWorkerResponseMessage): void {
    const pending = this.pendingCalls.get(message.id);
    if (!pending) return;
    this.pendingCalls.delete(message.id);
    if (message.error) {
      pending.reject(deserializeWorkerError(message.error));
      return;
    }
    pending.resolve(message.result);
  }

  private callSupervisor(
    method: "internal:hostForkedSession",
    params: unknown,
  ): Promise<unknown> {
    const id = ++this.callCounter;
    return new Promise((resolve, reject) => {
      this.pendingCalls.set(id, { resolve, reject });
      const sent = this.channel.send({
        kind: "call",
        id,
        method,
        params,
      });
      if (!sent) {
        this.pendingCalls.delete(id);
        reject(new Error("Session worker channel is closed"));
      }
    });
  }

  /** Destroy every session and optionally wait for destroy background work. */
  private shutdownWork(waitForBackgroundWork: boolean): Promise<void> {
    if (!this.destroyAllPromise) {
      this.destroyAllPromise = this.bridge.destroyAll().catch((error) => {
        process.stderr.write(
          `[session-worker] shutdown cleanup failed: ${(error as Error).message}\n`,
        );
      });
    }
    if (!waitForBackgroundWork) return this.destroyAllPromise;
    return this.destroyAllPromise.then(() =>
      this.bridge.waitForPendingBackgroundWork(),
    );
  }

  /**
   * SIGTERM/SIGINT handler (retire escalation). srt's own signal listeners run
   * cleanup but never exit, so explicitly finish after best-effort destroyAll,
   * bounded by `signalShutdownTimeoutMs` so a hung cleanup cannot strand the
   * worker until the supervisor's SIGKILL.
   */
  handleSignal(signal: NodeJS.Signals): void {
    if (signal !== "SIGTERM" && signal !== "SIGINT") return;
    if (this.finished || this.signalShuttingDown) return;
    this.signalShuttingDown = true;
    for (const pending of this.pendingCalls.values()) {
      pending.reject(new Error(`Session worker received ${signal}`));
    }
    this.pendingCalls.clear();
    const timer = setTimeout(() => {
      this.finish(1);
    }, this.signalShutdownTimeoutMs);
    timer.unref?.();
    void this.shutdownWork(false)
      .catch(() => {
        // shutdownWork already logs destroy errors; exit must still happen.
      })
      .finally(() => {
        clearTimeout(timer);
        this.finish(0);
      });
  }

  /**
   * Supervisor died (or closed the channel): no one is left to answer, so run
   * best-effort cleanup and exit. A hung cleanup must not turn into an orphan
   * worker, so the timer forces exit after the configured budget.
   */
  private async handleDisconnect(): Promise<void> {
    if (this.disconnected || this.finished || this.signalShuttingDown) return;
    this.disconnected = true;
    for (const pending of this.pendingCalls.values()) {
      pending.reject(new Error("Supervisor disconnected"));
    }
    this.pendingCalls.clear();
    const timer = setTimeout(() => {
      this.finish(1);
    }, this.disconnectShutdownTimeoutMs);
    timer.unref?.();
    try {
      await this.shutdownWork(false);
    } finally {
      clearTimeout(timer);
      this.finish(0);
    }
  }

  private finish(code: number): void {
    if (this.finished) return;
    this.finished = true;
    this.exit(code);
  }
}

/**
 * Production worker entry: wire the process IPC channel to a host and keep the
 * process alive until shutdown/disconnect. Returns the host (tests may hold it).
 */
export function startSessionWorkerHost(
  options: { exit?: (code: number) => void } = {},
): SessionWorkerHost {
  return new SessionWorkerHost({
    channel: createProcessWorkerChannel(),
    exit: options.exit ?? ((code) => process.exit(code)),
  });
}
