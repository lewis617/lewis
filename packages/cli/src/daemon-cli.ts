/**
 * daemon-cli.ts — Entry point for `lewis --daemon <socket-path>` mode.
 *
 * Starts a DaemonServer that serves JSON-RPC over a local socket (a unix domain
 * socket on POSIX, a named pipe on Windows). It is launched detached
 * (nohup/setsid) on the machine that owns the repository and reached either
 * over its socket path directly or through a tunnel such as `ssh -L`; multiple
 * attach/detach cycles share one process, so sessions and pending permissions
 * survive client disconnects. The net server keeps the process alive — there is
 * no stdin to wait on.
 */

import {
  ensureRuntimeDeps,
  installUnhandledRejectionClaim,
  rethrowUnhandledRejection,
} from "./core/index.js";
import { DaemonServer } from "./stdio/daemonServer.js";
import { resolveDaemonSocket } from "./daemon/socketPath.js";

export async function startDaemonCli(socketPath: string): Promise<void> {
  // This process is resident and holds every session a client attached to, so a
  // REPL script that leaves a promise unread must not take it — and them — down
  // with it: those rejections are claimed and logged, everything else keeps the
  // process's previous behavior (Node's default, i.e. exit 1 with the stack on
  // stderr, which the launcher redirects into daemon.log).
  installUnhandledRejectionClaim({
    report: (note) => console.error(`[daemon] ${note}`),
    crash: rethrowUnhandledRejection,
  });

  // Resolve the address exactly like the client does. The default path is the
  // one name both sides must agree on, and on Windows it is reachable only in
  // its pipe form — a caller that spells it out (`lewis --daemon
  // ~/.lewis/daemon.sock`) must land on the same pipe the client derives, not on
  // an EACCES. An explicit pipe name, or any other path, is used verbatim so a
  // wrong address still fails loudly instead of being silently renamed.
  const resolvedSocketPath = resolveDaemonSocket(process.platform, socketPath);

  const server = new DaemonServer({
    socketPath: resolvedSocketPath,
  });
  await server.start();

  // Install the on-demand runtime dependencies (image codec + ripgrep + search
  // tools) *after* the socket is listening. The desktop client waits 10s for
  // this socket to accept and reports "初始化失败" when it does not; a cold-cache
  // install pulls ~25MB, which takes longer than that on a slow link — blocking
  // `server.start()` behind it turned a first launch that was merely slow into
  // one that looked like a crash. Nothing races: each tool resolves its
  // dependency lazily, and `onInstalled` resets those memos as each one lands, so
  // a turn that ran while the download was in flight is re-resolved afterwards.
  // A failure here is non-fatal by construction (`ensureRuntimeDeps` never
  // throws); the affected tool degrades.
  void ensureRuntimeDeps();
  // Ready — any error that follows goes to the daemon log via stderr.
}
