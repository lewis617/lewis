/**
 * Reusable line-delimited JSON-RPC client for the lewis daemon.
 *
 * S0 底座：desktop / 外部宿主可直接复用，不依赖 packages/cli 的 CLI 主入口图。
 * 支持：
 *   - POSIX unix socket 与 Windows named pipe 地址推导（与 daemon 端共用一份规则）；
 *   - 按需自动拉起 `lewis --daemon <socket>`；
 *   - `initialize` 握手（可选自动执行）；
 *   - request / response 关联、通知分发（含无 sessionId 的全局通知）；
 *   - 连接断开时拒绝在途请求，并在重连后重放未决审批（`listPendingPermissions`）。
 */
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { resolveDaemonRuntime } from "../../daemon/runtime.js";
import {
  DEFAULT_DAEMON_SOCKET_FILE,
  resolveDaemonSocket,
} from "../../daemon/socketPath.js";
import { spawnHidden } from "../../core/utils/execFileHidden.js";
import type {
  DaemonInfo,
  InitializeParams,
  InitializeResult,
  RequestMethod,
  ClientNotificationMethod,
} from "../../core/types/stdioProtocol.js";

export class DaemonClientError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "DaemonClientError";
    this.code = code;
  }
}

export class DaemonTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`Daemon request timed out after ${timeoutMs}ms: ${method}`);
    this.name = "DaemonTimeoutError";
  }
}

export type NotificationHandler = (
  params: unknown,
  sessionId?: string,
) => void;
export type Unsubscribe = () => void;

export interface DaemonClientOptions {
  /** Defaults to the platform-correct lewis daemon default socket. */
  socketPath?: string;
  /** Path to `packages/cli/bin/lewis.js`; required for auto-start. */
  lewisBin?: string;
  /** Auto-start the daemon when no listener is reachable (default true). */
  autoStart?: boolean;
  /** How long to wait for an on-demand daemon to accept connections. */
  connectTimeoutMs?: number;
  /** Explicit daemon log path (defaults to `~/.lewis/logs/daemon.log`). */
  daemonLogPath?: string;
  /**
   * When provided, `ensureConnected()` performs the `initialize` handshake
   * automatically and stores the resulting session id. On reconnect the
   * previous session is re-attached via `restoreSessionId`.
   */
  initialize?: InitializeParams;
  /** Replay pending approvals after (re)connect (default true when initialized). */
  replayPendingApprovals?: boolean;
  env?: NodeJS.ProcessEnv;
  log?: (...args: unknown[]) => void;
}

export interface DaemonRequestOptions {
  timeoutMs?: number;
}

export interface DaemonRestartOptions {
  /** Identity captured before shutdown, used for its pid fallback. */
  knownInfo?: DaemonInfo;
  /** How long to await the shutdown RPC reply (daemon then closes/exits). */
  shutdownTimeoutMs?: number;
  /** How long to wait for the socket to stop accepting connections. */
  waitTimeoutMs?: number;
  /** How long to wait after SIGTERM before escalating to SIGKILL. */
  killWaitTimeoutMs?: number;
  /** Poll interval while waiting for the socket to disappear. */
  pollIntervalMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function clearTimer(pending: PendingRequest): void {
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class LewisDaemonClient {
  private readonly options: DaemonClientOptions;
  private readonly log: (...args: unknown[]) => void;
  private readonly socketPath: string;
  private socket?: net.Socket;
  private lineReader?: readline.Interface;
  private connecting?: Promise<void>;
  private disposed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly handlers = new Map<string, Set<NotificationHandler>>();
  private readonly globalHandlers = new Map<string, Set<NotificationHandler>>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly reconnectHandlers = new Set<(sessionId?: string) => void>();
  private sessionId: string | undefined;
  private initializeReplyValue: InitializeResult | undefined;
  private reconnectCount = 0;
  /** True while restartDaemon tears down the old socket: close handlers are
   * suppressed for that expected drop so hosts do not treat it as a failure. */
  private restarting = false;
  private restartPromise: Promise<DaemonInfo | undefined> | undefined;

  constructor(options: DaemonClientOptions = {}) {
    this.options = options;
    this.log = options.log ?? (() => {});
    const base =
      options.socketPath ??
      DEFAULT_DAEMON_SOCKET_FILE;
    this.socketPath =
      options.socketPath !== undefined
        ? resolveDaemonSocket(process.platform, options.socketPath)
        : resolveDaemonSocket(
            process.platform,
            base,
          );
  }

  get isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  /** Resolved unix socket path / Windows pipe name this client talks to. */
  get resolvedSocketPath(): string {
    return this.socketPath;
  }

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  get initialization(): InitializeResult | undefined {
    return this.initializeReplyValue;
  }

  /** Connect (and initialize if configured). Reconnects after a drop. */
  async ensureConnected(): Promise<void> {
    if (this.disposed) throw new Error("Daemon client has been disposed");
    if (this.socket && !this.socket.destroyed) return;
    if (!this.connecting) {
      this.connecting = this.connectWithStart()
        .then(() => this.afterConnect())
        .finally(() => {
          this.connecting = undefined;
        });
    }
    await this.connecting;
  }

  /** Explicit connect+initialize helper for hosts that want it by name. */
  async connect(): Promise<InitializeResult | undefined> {
    await this.ensureConnected();
    return this.initializeReplyValue;
  }

  /** Force a reconnect on the next call (closes any live socket first). */
  disconnect(): void {
    const socket = this.socket;
    if (socket && !socket.destroyed) socket.destroy();
  }

  async reconnect(): Promise<InitializeResult | undefined> {
    this.disconnect();
    await this.ensureConnected();
    return this.initializeReplyValue;
  }

  /**
   * Identity handshake (`version` + bundle hash). Returns undefined for an old
   * daemon that does not implement `getDaemonInfo` or does not answer in time —
   * callers treat that as a mismatch without turning it into an error.
   */
  async getDaemonInfo(timeoutMs = 3_000): Promise<DaemonInfo | undefined> {
    try {
      const raw = await this.request("getDaemonInfo", undefined, "", {
        timeoutMs,
      });
      if (!raw || typeof raw !== "object") return undefined;
      const info = raw as {
        version?: unknown;
        buildId?: unknown;
        pid?: unknown;
      };
      if (typeof info.version !== "string" || !info.version) return undefined;
      return {
        version: info.version,
        buildId: typeof info.buildId === "string" ? info.buildId : undefined,
        pid:
          typeof info.pid === "number" && Number.isFinite(info.pid)
            ? info.pid
            : undefined,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Gracefully replace the running daemon (or start one when absent):
   * shutdown RPC → wait until the socket is unreachable → SIGTERM/SIGKILL
   * fallback when the daemon advertised a pid → reconnect (spawning the
   * configured CLI if needed). The old socket's close event is suppressed so
   * hosts keep using this client after the new connection is adopted.
   */
  async restartDaemon(
    options: DaemonRestartOptions = {},
  ): Promise<DaemonInfo | undefined> {
    if (this.restartPromise) return this.restartPromise;
    let run: Promise<DaemonInfo | undefined>;
    run = this.performRestart(options).finally(() => {
      if (this.restartPromise === run) this.restartPromise = undefined;
    });
    this.restartPromise = run;
    return run;
  }

  async initialize(params?: InitializeParams): Promise<InitializeResult> {
    await this.ensureConnectedRaw();
    const effective = params ?? this.options.initialize;
    if (!effective) {
      throw new Error("initialize params are required");
    }
    const reply = (await this.request("initialize", effective)) as InitializeResult;
    this.applyInitializeReply(reply);
    return reply;
  }

  async request(
    method: RequestMethod | string,
    params?: unknown,
    sessionId?: string,
    options?: DaemonRequestOptions,
  ): Promise<unknown> {
    await this.ensureConnected();
    const socket = this.socket;
    if (!socket) throw new Error("Not connected to lewis daemon");
    const id = this.nextId;
    this.nextId += 1;
    const envelope: Record<string, unknown> = { id, method };
    if (params !== undefined) envelope.params = params;
    const sid = sessionId ?? this.sessionId;
    if (sid) envelope.sessionId = sid;
    return await new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject };
      const timeoutMs = options?.timeoutMs;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new DaemonTimeoutError(String(method), timeoutMs));
        }, timeoutMs);
        pending.timer.unref?.();
      }
      this.pending.set(id, pending);
      try {
        socket.write(JSON.stringify(envelope) + "\n");
      } catch (error) {
        this.pending.delete(id);
        clearTimer(pending);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(
    method: ClientNotificationMethod | string,
    params?: unknown,
    sessionId?: string,
  ): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      this.log("notify dropped (not connected)", method);
      return;
    }
    const envelope: Record<string, unknown> = { method };
    if (params !== undefined) envelope.params = params;
    const sid = sessionId ?? this.sessionId;
    if (sid) envelope.sessionId = sid;
    try {
      socket.write(JSON.stringify(envelope) + "\n");
    } catch (error) {
      this.log("notify failed", method, errorMessage(error));
    }
  }

  onNotification(method: string, handler: NotificationHandler): Unsubscribe {
    return addHandler(this.handlers, method, handler);
  }

  /** Handler for notifications that carry no sessionId (global/broadcast). */
  onGlobalNotification(
    method: string,
    handler: NotificationHandler,
  ): Unsubscribe {
    return addHandler(this.globalHandlers, method, handler);
  }

  onClosed(handler: () => void): Unsubscribe {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onReconnect(handler: (sessionId?: string) => void): Unsubscribe {
    this.reconnectHandlers.add(handler);
    return () => this.reconnectHandlers.delete(handler);
  }

  dispose(): void {
    this.disposed = true;
    const socket = this.socket;
    this.socket = undefined;
    this.closeLineReader();
    if (socket && !socket.destroyed) socket.destroy();
    const error = new Error("Daemon client disposed");
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimer(pending);
      pending.reject(error);
    }
  }

  // ── connection lifecycle ──────────────────────────────────────

  private async performRestart(
    options: DaemonRestartOptions,
  ): Promise<DaemonInfo | undefined> {
    if (this.disposed) throw new Error("Daemon client has been disposed");
    await this.ensureConnected();
    const knownInfo = options.knownInfo ?? (await this.getDaemonInfo());
    const pid = knownInfo?.pid;
    const pollMs = options.pollIntervalMs ?? 100;
    const waitTimeoutMs = options.waitTimeoutMs ?? 10_000;
    const killWaitTimeoutMs = options.killWaitTimeoutMs ?? 2_000;
    this.restarting = true;
    try {
      this.log(
        "restarting lewis daemon",
        this.socketPath,
        pid ? `pid ${pid}` : "",
      );
      try {
        await this.request("shutdown", {}, "", {
          timeoutMs: options.shutdownTimeoutMs ?? 10_000,
        });
      } catch (error) {
        // Older daemons tear the socket down without replying; the socket-down
        // wait and pid signal fallback below still handle that case.
        this.log("shutdown request ended", errorMessage(error));
      }
      this.rejectPending(new Error("Lewis daemon is restarting"));
      this.disconnect();
      let down = await this.waitForSocketDown(waitTimeoutMs, pollMs);
      if (!down && pid && pid > 0 && pid !== process.pid) {
        this.log("lewis daemon still reachable; sending SIGTERM", pid);
        this.sendSignal(pid, "SIGTERM");
        down = await this.waitForSocketDown(killWaitTimeoutMs, pollMs);
        if (!down) {
          this.log("lewis daemon still reachable; sending SIGKILL", pid);
          this.sendSignal(pid, "SIGKILL");
          down = await this.waitForSocketDown(1_000, pollMs);
        }
      }
      if (!down) {
        throw new Error(
          `Timed out waiting for lewis daemon on ${this.socketPath} to stop`,
        );
      }
      await this.ensureConnected();
      return await this.getDaemonInfo();
    } finally {
      this.restarting = false;
    }
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimer(pending);
      pending.reject(error);
    }
  }

  private async waitForSocketDown(
    timeoutMs: number,
    pollMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!(await this.isSocketReachable())) return true;
      if (Date.now() >= deadline) return false;
      await sleep(pollMs);
    }
  }

  private isSocketReachable(): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const socket = net.createConnection(this.socketPath);
      const finish = (reachable: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        socket.removeAllListeners();
        socket.destroy();
        resolve(reachable);
      };
      timer = setTimeout(() => finish(false), 300);
      timer.unref?.();
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
  }

  private sendSignal(pid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(pid, signal);
    } catch (error) {
      this.log("failed to signal lewis daemon", pid, signal, errorMessage(error));
    }
  }

  private async ensureConnectedRaw(): Promise<void> {
    if (this.disposed) throw new Error("Daemon client has been disposed");
    if (this.socket && !this.socket.destroyed) return;
    if (!this.connecting) {
      this.connecting = this.connectWithStart().finally(() => {
        this.connecting = undefined;
      });
    }
    await this.connecting;
  }

  private async afterConnect(): Promise<void> {
    if (this.options.initialize && !this.initializeReplyValue) {
      const params: InitializeParams = {
        ...this.options.initialize,
        ...(this.sessionId && !this.options.initialize.restoreSessionId
          ? { restoreSessionId: this.sessionId }
          : {}),
      };
      const reply = (await this.request("initialize", params)) as InitializeResult;
      this.applyInitializeReply(reply);
    } else if (
      this.options.initialize &&
      this.initializeReplyValue &&
      this.reconnectCount > 0 &&
      this.sessionId
    ) {
      // Reconnect: re-attach the previous session rather than creating a new one.
      const params: InitializeParams = {
        ...this.options.initialize,
        restoreSessionId: this.sessionId,
      };
      const reply = (await this.request("initialize", params)) as InitializeResult;
      this.applyInitializeReply(reply);
    }
    if (this.reconnectCount > 0) {
      for (const handler of [...this.reconnectHandlers]) {
        try {
          handler(this.sessionId);
        } catch (error) {
          this.log("reconnect handler failed", errorMessage(error));
        }
      }
    }
    const shouldReplay =
      this.options.replayPendingApprovals ??
      Boolean(this.options.initialize);
    if (shouldReplay) {
      await this.replayPendingApprovals();
    }
  }

  private applyInitializeReply(reply: InitializeResult): void {
    this.initializeReplyValue = reply;
    if (reply && typeof reply.sessionId === "string") {
      this.sessionId = reply.sessionId;
    }
  }

  /**
   * Attach snapshot replay: pending approvals outlive a disconnected client.
   * Fetches `listPendingPermissions` and re-dispatches each as a local
   * `permissionRequest` notification so hosts render the approval cards again.
   */
  async replayPendingApprovals(): Promise<void> {
    let result: unknown;
    try {
      result = await this.request("listPendingPermissions");
    } catch (error) {
      this.log("pending approval replay failed", errorMessage(error));
      return;
    }
    const requests =
      result &&
      typeof result === "object" &&
      "requests" in result &&
      Array.isArray((result as { requests: unknown }).requests)
        ? (result as {
            requests: Array<{
              requestId: string;
              sessionId?: string;
              context: unknown;
            }>;
          }).requests
        : [];
    for (const request of requests) {
      this.dispatchNotification(
        "permissionRequest",
        { requestId: request.requestId, context: request.context },
        request.sessionId ?? this.sessionId,
      );
    }
  }

  private async connectWithStart(): Promise<void> {
    if (this.options.autoStart === false) {
      const socket = await this.tryConnect();
      this.adopt(socket);
      return;
    }
    try {
      const socket = await this.tryConnect();
      this.adopt(socket);
      return;
    } catch {
      // fall through to auto-start
    }

    this.log("starting lewis daemon", this.socketPath);
    let spawnError: Error | undefined;
    let exitCode: number | undefined;
    const child = await this.spawnDaemon();
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("exit", (code) => {
      exitCode = code ?? -1;
    });

    const timeoutMs = this.options.connectTimeoutMs ?? 10_000;
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      await sleep(250);
      try {
        const socket = await this.tryConnect();
        this.adopt(socket);
        return;
      } catch (error) {
        lastError = error;
      }
      if (spawnError) {
        throw new Error(
          `Failed to start lewis daemon: ${spawnError.message}`,
        );
      }
      if (exitCode !== undefined) {
        const graceDeadline = Date.now() + 1_500;
        while (Date.now() < graceDeadline) {
          await sleep(250);
          try {
            const socket = await this.tryConnect();
            this.adopt(socket);
            return;
          } catch (error) {
            lastError = error;
          }
        }
        throw new Error(
          `lewis daemon exited with code ${exitCode} before listening: ${errorMessage(lastError)}`,
        );
      }
    }
    throw new Error(
      `Timed out waiting for lewis daemon on ${this.socketPath}: ${errorMessage(lastError)}`,
    );
  }

  private tryConnect(): Promise<net.Socket> {
    return new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const onError = (error: Error) => {
        socket.destroy();
        reject(error);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.removeListener("error", onError);
        resolve(socket);
      });
    });
  }

  private async spawnDaemon(): Promise<ChildProcess> {
    const lewisBin = this.options.lewisBin;
    if (!lewisBin) {
      throw new Error("lewisBin is required to auto-start the lewis daemon");
    }
    let logFd: number | undefined;
    const logPath =
      this.options.daemonLogPath ??
      path.join(os.homedir(), ".lewis", "logs", "daemon.log");
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      logFd = fs.openSync(logPath, "a");
    } catch (error) {
      this.log("cannot open daemon log", errorMessage(error));
      logFd = undefined;
    }
    const stdio: Array<"ignore" | number> =
      logFd === undefined
        ? ["ignore", "ignore", "ignore"]
        : ["ignore", logFd, logFd];
    try {
      // Which exe hosts the daemon matters: when the host is Electron (desktop
      // main process) the default would be the installed app binary, and a
      // resident daemon keeps it — and with it the install directory — locked.
      // Under Electron the managed Node.js runtime hosts it instead; see
      // ../../daemon/runtime.ts.
      const runtime = await resolveDaemonRuntime({
        env: this.options.env,
        log: this.log,
      });
      this.log("spawning lewis daemon", runtime.command, this.socketPath);
      const child = spawnHidden(
        runtime.command,
        [lewisBin, "--daemon", this.socketPath],
        {
          detached: true,
          stdio,
          windowsHide: true,
          env: runtime.env,
          // The resident daemon must not inherit the host's cwd: under the
          // installed Electron app that cwd is the install directory, and a
          // live process sitting in a directory holds a handle on it on
          // Windows — `desktop:install` then fails to clear it with EPERM.
          // Sessions carry their own workdir, so the launch cwd is unused;
          // anchor at home instead (the CLI's startDaemon does the same).
          cwd: os.homedir(),
        },
      );
      child.unref();
      return child;
    } finally {
      if (logFd !== undefined) {
        try {
          fs.closeSync(logFd);
        } catch {
          // ignore
        }
      }
    }
  }

  private adopt(socket: net.Socket): void {
    this.socket = socket;
    if (this.initializeReplyValue) this.reconnectCount += 1;
    const reader = readline.createInterface({
      input: socket,
      crlfDelay: Infinity,
    });
    this.lineReader = reader;
    reader.on("line", (line) => this.handleLine(line));
    reader.on("error", () => {});
    socket.on("error", () => {});
    socket.on("close", () => this.handleSocketClosed(socket));
  }

  private closeLineReader(): void {
    if (!this.lineReader) return;
    try {
      this.lineReader.close();
    } catch {
      // ignore
    }
    this.lineReader = undefined;
  }

  private handleSocketClosed(socket: net.Socket): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.closeLineReader();
    const error = new Error("Connection to lewis daemon closed");
    this.rejectPending(error);
    if (this.restarting) return;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler();
      } catch (handlerError) {
        this.log("close handler failed", errorMessage(handlerError));
      }
    }
  }

  private dispatchNotification(
    method: string,
    params: unknown,
    sessionId?: string,
  ): void {
    const targets = new Set<NotificationHandler>();
    for (const handler of this.handlers.get(method) ?? []) targets.add(handler);
    if (!sessionId) {
      for (const handler of this.globalHandlers.get(method) ?? []) {
        targets.add(handler);
      }
    }
    for (const handler of targets) {
      try {
        handler(params, sessionId);
      } catch (error) {
        this.log(
          "notification handler failed",
          method,
          errorMessage(error),
        );
      }
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      this.log("ignoring malformed daemon line", trimmed.slice(0, 200));
      return;
    }
    const id =
      typeof message.id === "number" || typeof message.id === "string"
        ? message.id
        : undefined;
    if (id !== undefined) {
      if (typeof id !== "number") return;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimer(pending);
      if (message.error && typeof message.error === "object") {
        const error = message.error as { code?: unknown; message?: unknown };
        pending.reject(
          new DaemonClientError(
            typeof error.message === "string"
              ? error.message
              : "Daemon RPC error",
            typeof error.code === "number" ? error.code : undefined,
          ),
        );
        return;
      }
      pending.resolve(message.result);
      return;
    }
    const method =
      typeof message.method === "string" ? message.method : undefined;
    if (!method) return;
    const sessionId =
      typeof message.sessionId === "string" ? message.sessionId : undefined;
    if (method === "sessionIdChange" && sessionId) {
      const params = message.params as { sessionId?: unknown } | undefined;
      if (params && typeof params.sessionId === "string") {
        this.sessionId = params.sessionId;
      }
    }
    this.dispatchNotification(method, message.params, sessionId);
  }
}

function addHandler(
  map: Map<string, Set<NotificationHandler>>,
  method: string,
  handler: NotificationHandler,
): Unsubscribe {
  let set = map.get(method);
  if (!set) {
    set = new Set();
    map.set(method, set);
  }
  set.add(handler);
  return () => {
    set?.delete(handler);
  };
}
