/**
 * Daemon transport adapter for the lewis desktop main process.
 *
 * Uses the narrow @lewis617/lewis/host LewisDaemonClient speaking to the
 * shared lewis daemon over a unix socket / Windows named pipe. The daemon is a
 * supervisor that routes session requests to per-session worker processes:
 * requests carry the sessionId on the envelope, and notifications are
 * broadcast with sessionId so the NotificationRouter can demultiplex them.
 *
 * Global / initialize requests must NOT inherit a default session id from the
 * client's internal state (LewisDaemonClient tracks the last sessionIdChange),
 * so this adapter always passes an explicit sessionId — "" for global calls,
 * which the client's `if (sid)` check turns into an envelope without
 * sessionId.
 */

import * as path from "node:path";
import { app } from "electron";
import {
  LewisDaemonClient,
  defaultDaemonLogPath,
  resolveCliEntry,
  verifyDaemonIdentity,
  type ClientNotificationMethod,
  type DaemonClientOptions,
  type DaemonInfo,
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

/**
 * Bundled CLI dir shipped by electron-builder as an extraResource:
 * `<resources>/cli` packaged, `<app>/resources/cli` in dev. A packaged install
 * dir is read-only on macOS/Windows, so the CLI that actually runs is published
 * from here into the shared copy at `~/.lewis/cli` (see `resolveLewisBin`).
 */
export function bundledCliDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "cli")
    : path.join(app.getAppPath(), "resources", "cli");
}

/**
 * Resolve the authoritative CLI entry script the daemon runs: env override,
 * then the CLI bundled inside the app published into the shared copy at
 * `~/.lewis/cli/bin/lewis.js` — the same copy the CLI itself (`lewis daemon`)
 * and the Feishu bridge use.
 */
export interface ResolveLewisBinOptions {
  env?: NodeJS.ProcessEnv;
  /** Where to publish the copy (defaults to `~/.lewis/cli`; tests redirect it). */
  targetHomeDir?: string;
}

export function resolveLewisBin(options: ResolveLewisBinOptions = {}): string {
  const entry = resolveCliEntry({
    bundledDir: bundledCliDir(),
    targetHomeDir: options.targetHomeDir,
    envOverrides: ["LEWIS_CLI_PATH"],
    env: options.env ?? process.env,
    missingSourceError: (sourceEntry) =>
      `内置 CLI 缺失（${sourceEntry}）。请重新安装应用。`,
  });
  if (!entry) {
    throw new Error(`内置 CLI 缺失（${bundledCliDir()}）。请重新安装应用。`);
  }
  return entry;
}

export class DaemonTransport implements RpcClient {
  private readonly client: LewisDaemonClient;
  private readonly lewisBin: string;
  private readonly autoStart: boolean;
  private readonly log: (...args: unknown[]) => void;
  private readonly closedHandlers: ClosedHandler[] = [];
  private disposed = false;
  private closed = false;

  constructor(options: DaemonTransportOptions = {}) {
    this.lewisBin = options.lewisBin ?? resolveLewisBin();
    this.autoStart = options.autoStart ?? true;
    this.log =
      options.log ??
      ((...args: unknown[]) => {
        hostLog.info("[lewis-daemon]", ...args);
      });
    const clientOptions: DaemonClientOptions = {
      lewisBin: this.lewisBin,
      socketPath: options.socketPath,
      autoStart: options.autoStart ?? true,
      connectTimeoutMs: options.connectTimeoutMs,
      daemonLogPath: options.daemonLogPath ?? defaultDaemonLogPath(),
      // Re-surface pending approvals after attaching, so a window rebuilt or
      // reconnected still shows approval cards that outlive the client socket.
      replayPendingApprovals: true,
      env: options.env,
      log: this.log,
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
    // Remote transports (autoStart:false) are provisioned by remoteHosts.ts and
    // must never be restarted here; local connections publish their CLI build
    // and verify the daemon once per connect.
    if (this.autoStart) {
      // Re-publish on every connect: another host (CLI, Feishu bridge) may have
      // rewritten the shared copy since the last connection, and comparing the
      // daemon against a copy we did not write would silently adopt its build.
      const entry = resolveLewisBin();
      await verifyDaemonIdentity({ client: this.client, entry, log: this.log });
    }
  }

  /** User-requested local daemon restart (command palette action). */
  async restartDaemon(): Promise<DaemonInfo | undefined> {
    if (this.disposed) throw new Error("Daemon transport has been disposed");
    if (this.closed) {
      throw new Error(
        "连接已断开。lewis daemon 连接已关闭，请重新打开该会话。",
      );
    }
    return await this.client.restartDaemon();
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
