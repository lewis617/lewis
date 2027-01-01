/**
 * Test helper: an in-process stand-in for the daemon's spawned session
 * workers. Each "worker" is a real SessionWorkerHost + AgentBridge wired to a
 * pair of in-memory endpoints that speak the same supervisor protocol as the
 * production IPC channel. The supervisor code under test is untouched; only
 * the process boundary is simulated, so tests can also drive crashes, forced
 * kills and supervisor disconnects deterministically.
 */

import { AgentBridge } from "../../src/stdio/agentBridge.js";
import {
  SessionWorkerHost,
  type WorkerChannel,
} from "../../src/stdio/sessionWorker.js";
import type {
  SessionWorkerExitEvent,
  SessionWorkerFactory,
  SessionWorkerProcess,
  SessionWorkerSpawnOptions,
  SupervisorToWorkerMessage,
  WorkerToSupervisorMessage,
} from "../../src/stdio/sessionWorkerProtocol.js";

export interface InProcessWorkerRecord {
  readonly pid: number;
  readonly spawnOptions: SessionWorkerSpawnOptions;
  readonly host: SessionWorkerHost;
  readonly bridge: AgentBridge;
  readonly exited: boolean;
  readonly exitCode: number | undefined;
  readonly killed: boolean;
  readonly sentToWorker: SupervisorToWorkerMessage[];
  readonly sentToSupervisor: WorkerToSupervisorMessage[];
  /** Session id observed from the worker's initialize response, when any. */
  readonly sessionId: string | undefined;
  /** Simulate an abrupt worker crash (no cleanup, no shutdown reply). */
  crash(detail?: {
    code?: number | null;
    signal?: NodeJS.Signals | null;
    error?: string;
  }): void;
  /** Simulate the supervisor disappearing (closes the IPC channel). */
  disconnectSupervisor(): void;
}

export interface InProcessWorkers {
  factory: SessionWorkerFactory;
  readonly workers: InProcessWorkerRecord[];
  /** Crash the worker currently hosting `sessionId`. */
  crashSession(sessionId: string): void;
  /** All workers spawned with a restore id or bound to a session id. */
  forSession(sessionId: string): InProcessWorkerRecord | undefined;
}

export function createInProcessWorkers(): InProcessWorkers {
  const workers: InProcessWorkerRecord[] = [];
  let nextPid = 40000;

  const factory: SessionWorkerFactory = (
    spawnOptions: SessionWorkerSpawnOptions,
  ): SessionWorkerProcess => {
    const pid = nextPid++;
    const sentToWorker: SupervisorToWorkerMessage[] = [];
    const sentToSupervisor: WorkerToSupervisorMessage[] = [];
    let workerMessageListener:
      | ((message: SupervisorToWorkerMessage) => void)
      | undefined;
    let workerDisconnectListener: (() => void) | undefined;
    let supervisorMessageListener:
      | ((message: WorkerToSupervisorMessage) => void)
      | undefined;
    let supervisorExitListener:
      | ((event: SessionWorkerExitEvent) => void)
      | undefined;
    let pendingExitEvent: SessionWorkerExitEvent | undefined;
    let supervisorClosed = false;
    let workerClosed = false;
    let exitNotified = false;
    let exitCode: number | undefined;
    let killed = false;
    let sessionId: string | undefined;
    let host: SessionWorkerHost | undefined;
    let bridge: AgentBridge | undefined;

    const notifySupervisorExit = (event: SessionWorkerExitEvent) => {
      if (exitNotified) return;
      exitNotified = true;
      if (supervisorExitListener) {
        supervisorExitListener(event);
      } else {
        pendingExitEvent = event;
      }
    };

    const finishWorkerProcess = (
      code: number,
      event: SessionWorkerExitEvent,
    ) => {
      if (workerClosed) return;
      workerClosed = true;
      supervisorClosed = true;
      exitCode = code;
      queueMicrotask(() => notifySupervisorExit(event));
    };

    const workerChannel: WorkerChannel = {
      send(message, onSent) {
        if (workerClosed || supervisorClosed || !supervisorMessageListener) {
          return false;
        }
        sentToSupervisor.push(message);
        if (
          message.kind === "response" &&
          !sessionId &&
          message.error === undefined
        ) {
          const result = message.result;
          if (
            result &&
            typeof result === "object" &&
            typeof (result as { sessionId?: unknown }).sessionId === "string"
          ) {
            sessionId = (result as { sessionId: string }).sessionId;
          }
        }
        queueMicrotask(() => {
          if (supervisorClosed) return;
          supervisorMessageListener?.(message);
          onSent?.();
        });
        return true;
      },
      onMessage(listener) {
        workerMessageListener = listener;
      },
      onDisconnect(listener) {
        workerDisconnectListener = listener;
      },
    };

    const processImpl: SessionWorkerProcess = {
      get pid() {
        return pid;
      },
      send(message, onSent) {
        if (workerClosed || supervisorClosed || !workerMessageListener) {
          return false;
        }
        sentToWorker.push(message);
        queueMicrotask(() => {
          if (workerClosed) return;
          workerMessageListener?.(message);
          onSent?.();
        });
        return true;
      },
      onMessage(listener) {
        supervisorMessageListener = listener;
      },
      onExit(listener) {
        if (pendingExitEvent) {
          const event = pendingExitEvent;
          pendingExitEvent = undefined;
          listener(event);
          return;
        }
        supervisorExitListener = listener;
      },
      kill() {
        if (workerClosed) return;
        killed = true;
        workerClosed = true;
        supervisorClosed = true;
        exitCode = undefined;
        queueMicrotask(() => {
          notifySupervisorExit({ code: null, signal: "SIGKILL" });
        });
      },
    };

    const record: InProcessWorkerRecord = {
      get pid() {
        return pid;
      },
      spawnOptions,
      get host() {
        return host as SessionWorkerHost;
      },
      get bridge() {
        return bridge as AgentBridge;
      },
      get exited() {
        return workerClosed;
      },
      get exitCode() {
        return exitCode;
      },
      get killed() {
        return killed;
      },
      sentToWorker,
      sentToSupervisor,
      get sessionId() {
        return sessionId;
      },
      crash(detail) {
        if (workerClosed) return;
        workerClosed = true;
        supervisorClosed = true;
        exitCode = detail?.code ?? 1;
        queueMicrotask(() => {
          notifySupervisorExit({
            code: detail?.code ?? 1,
            signal: detail?.signal ?? null,
            ...(detail?.error ? { error: detail.error } : {}),
          });
        });
      },
      disconnectSupervisor() {
        if (supervisorClosed) return;
        supervisorClosed = true;
        queueMicrotask(() => {
          workerDisconnectListener?.();
        });
      },
    };

    host = new SessionWorkerHost({
      channel: workerChannel,
      exit: (code) => {
        finishWorkerProcess(code, { code, signal: null });
      },
    });
    bridge = (host as unknown as { bridge: AgentBridge }).bridge;
    workers.push(record);
    return processImpl;
  };

  return {
    factory,
    workers,
    crashSession(targetSessionId) {
      const record = this.forSession(targetSessionId);
      if (!record) {
        throw new Error(
          `No in-process worker found for session ${targetSessionId}`,
        );
      }
      record.crash();
    },
    forSession(targetSessionId) {
      return workers.find(
        (worker) =>
          worker.sessionId === targetSessionId ||
          worker.spawnOptions.restoreSessionId === targetSessionId,
      );
    },
  };
}
