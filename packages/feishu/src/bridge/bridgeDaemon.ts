/**
 * Daemon handle the Feishu bridge talks to.
 *
 * The bridge used to carry its own copy of the daemon JSON-RPC client (socket
 * resolution, auto-start, request/notification plumbing). It now wraps the
 * shared `LewisDaemonClient` from `@lewis617/lewis/host` — managed Node.js
 * runtime, shared CLI copy at `~/.lewis/cli` — and adds the one thing the
 * bridge needs on top: before the first request it publishes its own CLI
 * build into that shared copy and makes sure the resident daemon runs that
 * build, restarting it once when it does not.
 */
import {
  LewisDaemonClient,
  defaultDaemonLogPath,
  verifyDaemonIdentity,
} from "@lewis617/lewis/host";

import type { BridgeDaemon } from "./chatBridge.js";

export interface BridgeDaemonHandle extends BridgeDaemon {
  dispose(): void;
}

export interface CreateBridgeDaemonOptions {
  /** CLI entry to launch the daemon with (the shared copy, or `LEWIS_BIN`). */
  lewisBin: string;
  /** Resolved daemon socket path / Windows pipe name. */
  socketPath: string;
  log?: (...args: unknown[]) => void;
  env?: NodeJS.ProcessEnv;
  /** Test seam: hand in an already-built client (verification still runs). */
  client?: LewisDaemonClient;
}

export function createBridgeDaemon(
  options: CreateBridgeDaemonOptions,
): BridgeDaemonHandle {
  const client =
    options.client ??
    new LewisDaemonClient({
      socketPath: options.socketPath,
      lewisBin: options.lewisBin,
      autoStart: true,
      daemonLogPath: defaultDaemonLogPath(),
      replayPendingApprovals: false,
      env: options.env,
      log: options.log,
    });

  let verified = false;
  let verifying: Promise<void> | undefined;

  // A dropped connection means the next ensureConnected() has to check again
  // which build is answering: the daemon may have been replaced meanwhile.
  client.onClosed(() => {
    verified = false;
  });

  async function ensureVerified(): Promise<void> {
    await client.ensureConnected();
    if (verified) return;
    if (!verifying) {
      verifying = verifyDaemonIdentity({
        client,
        entry: options.lewisBin,
        log: options.log,
      })
        .then(() => {
          verified = true;
        })
        .finally(() => {
          verifying = undefined;
        });
    }
    await verifying;
  }

  return {
    ensureConnected: ensureVerified,
    // Always pass an explicit session: the shared client remembers the last
    // `sessionIdChange` it saw, and the bridge multiplexes several chats over
    // one connection — falling back to that would leak one chat id into others.
    request: (method, params, sessionId, requestOptions) =>
      client.request(method, params, sessionId ?? "", requestOptions),
    notify: (method, params, sessionId) => {
      client.notify(method, params, sessionId ?? "");
    },
    onNotification: (method, handler) => {
      client.onNotification(method, handler);
    },
    onClosed: (handler) => {
      client.onClosed(handler);
    },
    dispose: () => {
      client.dispose();
    },
  };
}
