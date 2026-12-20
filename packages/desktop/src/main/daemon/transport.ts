/**
 * Daemon transport adapter for the lewis desktop main process.
 *
 * Uses the narrow @lewis617/lewis/host LewisDaemonClient speaking to the
 * shared lewis daemon over a unix socket / Windows named pipe. The daemon
 * hosts every session in one process: requests carry the sessionId on the
 * envelope, and notifications are broadcast with sessionId so the
 * NotificationRouter can demultiplex them.
 *
 * Global / initialize requests must NOT inherit a default session id from the
 * client's internal state (LewisDaemonClient tracks the last sessionIdChange),
 * so this adapter always passes an explicit sessionId — "" for global calls,
 * which the client's `if (sid)` check turns into an envelope without
 * sessionId.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  LewisDaemonClient,
  type ClientNotificationMethod,
  type DaemonClientOptions,
  type RequestMethod,
  type ServerNotificationMethod,
} from "@lewis617/lewis/host";
import { hostLog } from "../hostLog";

export type NotificationHandler = (params: unknown, sessionId?: string) => void;
export type ClosedHandler = (reason: string) => void;

export interface RpcClient {
  request(
    method: RequestMethod,
    params?: unknown,
    sessionId?: string,
  ): Promise<unknown>;
  notify(
    method: ClientNotificationMethod,
    params?: unknown,
    sessionId?: string,
  ): void;
  onNotification(
    method: ServerNotificationMethod,
    handler: NotificationHandler,
  ): void;
}

export interface DaemonTransportOptions {
  /** Override the underlying daemon client (tests). */
  daemonClient?: LewisDaemonClient;
  /** Explicit path to packages/cli/bin/lewis.js (env LEWIS_CLI_PATH overrides). */
  lewisBin?: string;
  /** Override the daemon socket path (tests). */
  socketPath?: string;
  autoStart?: boolean;
  connectTimeoutMs?: number;
  daemonLogPath?: string;
  env?: NodeJS.ProcessEnv;
  log?: (...args: unknown[]) => void;
}

/** Resolve the local CLI entry script: env override, then repo layout. */
export function resolveLewisBin(): string {
  const override = process.env.LEWIS_CLI_PATH?.trim();
  if (override) return override;
  const candidates = [
    // dist/main/index.cjs -> packages/desktop/dist/main -> packages/cli
    path.resolve(__dirname, "../../../cli/bin/lewis.js"),
    // repo root / packages/cli (when run from the repo root)
    path.resolve(__dirname, "../../../../packages/cli/bin/lewis.js"),
    path.resolve(process.cwd(), "packages/cli/bin/lewis.js"),
    path.resolve(process.cwd(), "../cli/bin/lewis.js"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore and try next
    }
  }
  return candidates[0];
}

export function defaultDaemonLogPath(): string {
  return path.join(os.homedir(), ".lewis", "logs", "daemon.log");
}

export class DaemonTransport implements RpcClient {
  private readonly client: LewisDaemonClient;
  private readonly closedHandlers: ClosedHandler[] = [];
  private disposed = false;
  private closed = false;

  constructor(options: DaemonTransportOptions = {}) {
    const clientOptions: DaemonClientOptions = {
      lewisBin: options.lewisBin ?? resolveLewisBin(),
      socketPath: options.socketPath,
      autoStart: options.autoStart ?? true,
      connectTimeoutMs: options.connectTimeoutMs,
      daemonLogPath: options.daemonLogPath ?? defaultDaemonLogPath(),
      // Re-surface pending approvals after attaching, so a window rebuilt or
      // reconnected still shows approval cards that outlive the client socket.
      replayPendingApprovals: true,
      env: options.env,
      log:
        options.log ??
        ((...args: unknown[]) => {
          hostLog.info("[lewis-daemon]", ...args);
        }),
    };
    this.client =
      options.daemonClient ?? new LewisDaemonClient(clientOptions);
    this.client.onClosed(() => {
      if (this.disposed) return;
      this.fireClosed("连接已断开。lewis daemon 连接已关闭。");
    });
  }

  /** Establish the socket connection (auto-starting the daemon if needed). */
  async connect(): Promise<void> {
    if (this.disposed) throw new Error("Daemon transport has been disposed");
    await this.client.ensureConnected();
  }

  async request(
    method: RequestMethod,
    params?: unknown,
    sessionId?: string,
  ): Promise<unknown> {
    if (this.disposed || this.closed) {
      throw new Error(
        "连接已断开。lewis daemon 连接已关闭，请重新打开该会话。",
      );
    }
    return await this.client.request(method, params, sessionId ?? "");
  }

  notify(
    method: ClientNotificationMethod,
    params?: unknown,
    sessionId?: string,
  ): void {
    if (this.disposed || this.closed) return;
    this.client.notify(method, params, sessionId ?? "");
  }

  onNotification(
    method: ServerNotificationMethod,
    handler: NotificationHandler,
  ): void {
    this.client.onNotification(method, handler);
  }

  onClosed(handler: ClosedHandler): void {
    this.closedHandlers.push(handler);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.fireClosed("连接已断开。lewis daemon 客户端已关闭。");
    this.client.dispose();
  }

  private fireClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.closedHandlers.splice(0)) {
      try {
        handler(reason);
      } catch (error) {
        hostLog.error("[lewis-daemon] close handler failed:", error);
      }
    }
  }
}
