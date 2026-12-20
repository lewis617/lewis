/**
 * DaemonServer — JSON-RPC server over a local socket (a unix domain socket on
 * POSIX, a Windows named pipe) for resident background sessions.
 *
 * `lewis daemon …` subcommands (`src/daemon/commands.ts`) start it on demand
 * (`lewis --daemon <socket>`, detached, see there) and talk to it over the
 * socket; any other client can attach the same way, including through a tunnel
 * (`ssh -L`). All connections share one AgentBridge, so sessions and pending
 * tool permissions survive client detach/attach. A launched daemon is resident:
 * it keeps running (and generating) while no client is connected and never
 * auto-exits once the work settles. It goes away when told to shut down
 * gracefully (`lewis daemon stop` / `restart`, destroying sessions so
 * transcripts flush), when killed externally (reboot, `pkill`), and the next
 * client that finds the socket absent starts a fresh daemon on demand.
 */

import net from "net";
import * as fs from "fs";
import { AgentBridge, type AgentBridgeOptions } from "./agentBridge.js";
import type { DaemonInfo } from "../core/types/stdioProtocol.js";
import { readDaemonIdentity } from "../daemon/daemonIdentity.js";
import { JsonRpcConnection } from "./jsonRpcConnection.js";
import {
  describeListenError,
  isWindowsPipeName,
} from "../daemon/socketPath.js";

export interface DaemonServerOptions {
  socketPath: string;
  bridgeOptions?: AgentBridgeOptions;
  /** Override identity advertised by `getDaemonInfo` (tests). */
  daemonInfo?: DaemonInfo;
}

export class DaemonServer {
  private socketPath: string;
  private server: net.Server | undefined;
  private bridge: AgentBridge;
  private connections = new Set<JsonRpcConnection>();
  private sockets = new Set<net.Socket>();

  constructor(options: DaemonServerOptions) {
    this.socketPath = options.socketPath;
    this.bridge = new AgentBridge({
      ...options.bridgeOptions,
      daemonInfo:
        options.daemonInfo ??
        options.bridgeOptions?.daemonInfo ??
        readDaemonIdentity(),
      // Notifications go to every attached client; a fully detached daemon
      // has none, and the write is dropped silently (the attach snapshot
      // re-syncs state on reconnect).
      emit: (method, params, sessionId) => {
        for (const conn of this.connections) {
          conn.sendNotification(method, params, sessionId);
        }
      },
      // The `shutdown` RPC (lewis daemon stop/restart) destroys every session in
      // the bridge, then hands off here to tear the process down.
      onShutdownRequest: () => this.shutdown(),
    });
    this.server = net.createServer((socket) => {
      const conn = new JsonRpcConnection(socket, socket, this.bridge);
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

  get agentBridge(): AgentBridge {
    return this.bridge;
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

  stop(): Promise<void> {
    return new Promise((resolve) => {
      const server = this.server;
      if (!server) return resolve();
      this.server = undefined;
      server.close(() => resolve());
    });
  }

  /**
   * Graceful process exit for the `shutdown` RPC (`lewis daemon stop`/restart).
   * The bridge has already destroyed every session (each agent saved its
   * transcript and drained auto-memory); here we drop all client sockets, close
   * the listener, remove the socket file, then exit. The exit is guarded so a
   * test process that mocks process.exit (throwing or no-op) still observes the
   * teardown.
   */
  private shutdown(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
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
      // process.exit is mocked in tests — the teardown above is the effect.
    }
  }
}
