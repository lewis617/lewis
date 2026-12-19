import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import type { BridgeDaemon } from "./chatBridge.js";

/** Default daemon socket as a file path (same default as the lewis CLI). */
export function defaultDaemonSocketFile(): string {
  return path.join(os.homedir(), ".lewis", "daemon.sock");
}

/** libuv's Windows named-pipe prefixes (`\\.\pipe\` is the documented form). */
const WINDOWS_PIPE_PREFIXES = ["\\\\.\\pipe\\", "\\\\?\\pipe\\"] as const;

/** True when `socketPath` is already a Windows named-pipe name. */
export function isWindowsPipeName(socketPath: string): boolean {
  return WINDOWS_PIPE_PREFIXES.some((prefix) => socketPath.startsWith(prefix));
}

/** Mirror of the root CLI's per-path pipe name derivation. */
export function windowsPipeNameFor(socketFilePath: string): string {
  const digest = createHash("sha256")
    .update(socketFilePath)
    .digest("hex")
    .slice(0, 32);
  return `\\\\.\\pipe\\lewis-daemon-${digest}`;
}

function isSameFilePath(
  a: string,
  b: string,
  platform: NodeJS.Platform,
): boolean {
  if (a === b) return true;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return platform === "win32"
    ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
    : resolvedA === resolvedB;
}

/**
 * Mirror of the root CLI's socket resolver (`src/daemon/socketPath.ts`): POSIX
 * paths are used verbatim; on Windows the default `~/.lewis/daemon.sock` maps to
 * a per-user named pipe, and anything already pipe-shaped or explicitly named is
 * passed through.
 */
export function resolveDaemonSocket(
  platform: NodeJS.Platform,
  socketPath: string,
  defaultSocketFile: string = defaultDaemonSocketFile(),
): string {
  if (platform !== "win32") return socketPath;
  if (isWindowsPipeName(socketPath)) return socketPath;
  return isSameFilePath(socketPath, defaultSocketFile, platform)
    ? windowsPipeNameFor(path.resolve(socketPath))
    : socketPath;
}

export class DaemonRpcError extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "DaemonRpcError";
    this.code = code;
  }
}

export type Unsubscribe = () => void;

export interface DaemonRpcClientOptions {
  socketPath: string;
  /** Path to `packages/lewis/bin/lewis.js`; required to auto-start a daemon on demand. */
  lewisBin?: string;
  /** Auto-start `lewis --daemon <socketPath>` when nothing is listening. */
  autoStart?: boolean;
  /** How long to wait for an on-demand daemon to accept connections. */
  connectTimeoutMs?: number;
  /** Optional explicit daemon log path (defaults to `~/.lewis/logs/daemon.log`). */
  daemonLogPath?: string;
  log?: (...args: unknown[]) => void;
}

export interface DaemonRequestOptions {
  /** Reject and drop the pending request if no response arrives within this window. */
  timeoutMs?: number;
}

export class DaemonRpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`Daemon request timed out after ${timeoutMs}ms: ${method}`);
    this.name = "DaemonRpcTimeoutError";
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function clearPendingTimer(pending: PendingRequest): void {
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

/**
 * Line-delimited JSON-RPC client for the lewis daemon.
 *
 * One socket carries requests, responses and broadcast notifications; requests
 * are correlated by `id`, notifications are dispatched by `method` and the
 * envelope's `sessionId` is passed through so the bridge can demultiplex
 * multiple sessions sharing the connection.
 */
export class DaemonRpcClient implements BridgeDaemon {
  private readonly options: DaemonRpcClientOptions;
  private readonly log: (...args: unknown[]) => void;
  private socket?: net.Socket;
  private lineReader?: readline.Interface;
  private connecting?: Promise<void>;
  private disposed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly handlers = new Map<
    string,
    Set<(params: unknown, sessionId?: string) => void>
  >();
  private readonly closeHandlers = new Set<() => void>();

  constructor(options: DaemonRpcClientOptions) {
    this.options = options;
    this.log = options.log ?? (() => {});
  }

  get isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  async ensureConnected(): Promise<void> {
    if (this.disposed) throw new Error("Daemon client has been disposed");
    if (this.socket && !this.socket.destroyed) return;
    if (!this.connecting) {
      this.connecting = this.connectWithStart().finally(() => {
        this.connecting = undefined;
      });
    }
    await this.connecting;
  }

  async request(
    method: string,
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
    if (sessionId) envelope.sessionId = sessionId;
    return await new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject };
      const timeoutMs = options?.timeoutMs;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new DaemonRpcTimeoutError(method, timeoutMs));
        }, timeoutMs);
        pending.timer.unref?.();
      }
      this.pending.set(id, pending);
      try {
        socket.write(JSON.stringify(envelope) + "\n");
      } catch (error) {
        this.pending.delete(id);
        clearPendingTimer(pending);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown, sessionId?: string): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      this.log("notify dropped (not connected)", method);
      return;
    }
    const envelope: Record<string, unknown> = { method };
    if (params !== undefined) envelope.params = params;
    if (sessionId) envelope.sessionId = sessionId;
    try {
      socket.write(JSON.stringify(envelope) + "\n");
    } catch (error) {
      this.log("notify failed", method, errorMessage(error));
    }
  }

  onNotification(
    method: string,
    handler: (params: unknown, sessionId?: string) => void,
  ): Unsubscribe {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  onClosed(handler: () => void): Unsubscribe {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  dispose(): void {
    this.disposed = true;
    const socket = this.socket;
    this.socket = undefined;
    if (this.lineReader) {
      try {
        this.lineReader.close();
      } catch {
        // ignore
      }
      this.lineReader = undefined;
    }
    if (socket && !socket.destroyed) socket.destroy();
    const error = new Error("Daemon client disposed");
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearPendingTimer(pending);
      pending.reject(error);
    }
  }

  private async connectWithStart(): Promise<void> {
    try {
      const socket = await this.tryConnect();
      this.adopt(socket);
      return;
    } catch (error) {
      if (this.options.autoStart === false) {
        throw error instanceof Error ? error : new Error(String(error));
      }
    }

    this.log("starting lewis daemon", this.options.socketPath);
    let spawnError: Error | undefined;
    let exitCode: number | undefined;
    const child = this.spawnDaemon();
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
        throw new Error(`Failed to start lewis daemon: ${spawnError.message}`);
      }
      if (exitCode !== undefined) {
        // Another client may have won the startup race; give the socket a
        // brief grace window before treating the exit as a failure.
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
      `Timed out waiting for lewis daemon on ${this.options.socketPath}: ${errorMessage(lastError)}`,
    );
  }

  private tryConnect(): Promise<net.Socket> {
    return new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection(this.options.socketPath);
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

  private spawnDaemon(): ChildProcess {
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
      logFd === undefined ? ["ignore", "ignore", "ignore"] : ["ignore", logFd, logFd];
    try {
      const child = spawn(
        process.execPath,
        [lewisBin, "--daemon", this.options.socketPath],
        {
          detached: true,
          stdio,
          windowsHide: true,
          env: process.env,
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
    const reader = readline.createInterface({ input: socket, crlfDelay: Infinity });
    this.lineReader = reader;
    reader.on("line", (line) => this.handleLine(line));
    reader.on("error", () => {});
    socket.on("error", () => {});
    socket.on("close", () => this.handleSocketClosed(socket));
  }

  private handleSocketClosed(socket: net.Socket): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    if (this.lineReader) {
      try {
        this.lineReader.close();
      } catch {
        // ignore
      }
      this.lineReader = undefined;
    }
    const error = new Error("Connection to lewis daemon closed");
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearPendingTimer(pending);
      pending.reject(error);
    }
    for (const handler of [...this.closeHandlers]) {
      try {
        handler();
      } catch (handlerError) {
        this.log("close handler failed", errorMessage(handlerError));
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
    const id = typeof message.id === "number" ? message.id : undefined;
    if (id !== undefined) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearPendingTimer(pending);
      if (message.error && typeof message.error === "object") {
        const error = message.error as { code?: unknown; message?: unknown };
        pending.reject(
          new DaemonRpcError(
            typeof error.message === "string" ? error.message : "Daemon RPC error",
            typeof error.code === "number" ? error.code : undefined,
          ),
        );
        return;
      }
      pending.resolve(message.result);
      return;
    }
    const method = typeof message.method === "string" ? message.method : undefined;
    if (!method) return;
    const sessionId =
      typeof message.sessionId === "string" ? message.sessionId : undefined;
    const set = this.handlers.get(method);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(message.params, sessionId);
      } catch (handlerError) {
        this.log("notification handler failed", method, errorMessage(handlerError));
      }
    }
  }
}
