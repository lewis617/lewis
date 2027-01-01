/**
 * Minimal real-process stand-in for a session worker, used by
 * daemonServer.workers.integration.test.ts through the default spawner
 * (spawnSessionWorkerProcess). It speaks the supervisor IPC protocol directly
 * and has no SDK/AgentBridge dependency, so tests can assert real process
 * lifecycle (pids, crashes, forced process-group kill, shutdown flags).
 *
 * Behaviour is controlled per test via env (the worker inherits the supervisor
 * env) and via sendMessage text:
 * - initialize returns sessionId = restoreSessionId ?? workdir ?? env override
 *   (plus extra `workerPid` for assertions).
 * - sendMessage "crash" exits the process immediately without replying.
 * - sendMessage "hang" never replies.
 * - sendMessage "ask" emits a permissionRequest with local id "perm_1".
 * - internal:shutdown logs its params to FIXTURE_SHUTDOWN_LOG_FILE, replies and
 *   exits 0 — unless FIXTURE_IGNORE_SHUTDOWN=1 (simulates a wedged worker so
 *   the supervisor has to force-kill the process group).
 * - FIXTURE_SPAWN_GRANDCHILD=1 starts a long-lived child in the same process
 *   group and writes its pid to FIXTURE_GRANDCHILD_PID_FILE.
 * - FIXTURE_SPAWN_DETACHED_CHILD=1 starts a detached (new session/process
 *   group on POSIX, i.e. setsid-equivalent) long-lived child that escapes the
 *   worker's process group, writing its pid to FIXTURE_DETACHED_PID_FILE.
 *   FIXTURE_DETACHED_IGNORE_SIGTERM=1 makes that child ignore SIGTERM so the
 *   supervisor must reach it again during the SIGKILL phase.
 * - FIXTURE_IGNORE_SIGTERM=1 installs a SIGTERM listener that logs to
 *   FIXTURE_SIGNAL_LOG_FILE and ignores the signal (SIGTERM -> grace -> SIGKILL
 *   test).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";

const env = process.env;
let sessionId;
let pendingPermissionId;

if (env.FIXTURE_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {
    if (env.FIXTURE_SIGNAL_LOG_FILE) {
      fs.appendFileSync(
        env.FIXTURE_SIGNAL_LOG_FILE,
        JSON.stringify({ signal: "SIGTERM", pid: process.pid }) + "\n",
      );
    }
  });
}

if (env.FIXTURE_SPAWN_GRANDCHILD === "1") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  if (env.FIXTURE_GRANDCHILD_PID_FILE && child.pid) {
    fs.writeFileSync(env.FIXTURE_GRANDCHILD_PID_FILE, String(child.pid));
  }
}

if (env.FIXTURE_SPAWN_DETACHED_CHILD === "1") {
  const code =
    env.FIXTURE_DETACHED_IGNORE_SIGTERM === "1"
      ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"
      : "setInterval(() => {}, 1000);";
  const child = spawn(process.execPath, ["-e", code], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (env.FIXTURE_DETACHED_PID_FILE && child.pid) {
    fs.writeFileSync(env.FIXTURE_DETACHED_PID_FILE, String(child.pid));
  }
}

function send(message) {
  if (process.connected) process.send(message);
}

function respond(id, result) {
  send({ kind: "response", id, result: result ?? null });
}

function respondError(id, code, message) {
  send({ kind: "response", id, error: { code, message } });
}

process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  if (message.kind === "notification") {
    if (
      message.method === "permissionResponse" &&
      message.params &&
      message.params.requestId === pendingPermissionId
    ) {
      const requestId = pendingPermissionId;
      pendingPermissionId = undefined;
      send({
        kind: "event",
        method: "permissionResolved",
        params: { requestId },
        sessionId,
      });
    }
    return;
  }
  if (message.kind !== "request") return;
  const { id, method } = message;
  const params =
    message.params && typeof message.params === "object"
      ? message.params
      : {};

  switch (method) {
    case "initialize": {
      sessionId =
        params.restoreSessionId ||
        params.workdir ||
        env.FIXTURE_SESSION_ID ||
        `fixture-${process.pid}`;
      respond(id, {
        sessionId,
        currentWorkdir: params.workdir ?? "/fixture",
        sessionCwd: params.workdir ?? "/fixture",
        permissionMode: "default",
        latestTotalTokens: 0,
        workerPid: process.pid,
      });
      return;
    }
    case "destroy": {
      sessionId = undefined;
      respond(id, { worktreeRemoved: false, worktreeRemoval: "none" });
      return;
    }
    case "listDaemonSessions": {
      respond(id, {
        sessions: sessionId
          ? [
              {
                sessionId,
                sessionCwd: "/fixture",
                isLoading: false,
                hasRunningBackgroundWork: false,
                hasPendingMessages: false,
                messageCount: 0,
              },
            ]
          : [],
      });
      return;
    }
    case "listPendingPermissions": {
      respond(id, {
        requests: pendingPermissionId
          ? [
              {
                requestId: pendingPermissionId,
                sessionId,
                context: {
                  toolName: "Bash",
                  permissionMode: "default",
                  toolInput: { command: "ls" },
                },
              },
            ]
          : [],
      });
      return;
    }
    case "getSessionInfo": {
      respond(id, {
        sessionId: sessionId ?? message.sessionId,
        currentWorkdir: "/fixture",
        sessionCwd: "/fixture",
        workspaceRoot: "/fixture",
        permissionMode: "default",
        latestTotalTokens: 0,
      });
      return;
    }
    case "sendMessage": {
      if (params.text === "crash") {
        process.exit(7);
      }
      if (params.text === "hang") return;
      if (params.text === "ask") {
        pendingPermissionId = "perm_1";
        send({
          kind: "event",
          method: "permissionRequest",
          params: {
            requestId: pendingPermissionId,
            context: {
              toolName: "Bash",
              permissionMode: "default",
              toolInput: { command: "ls" },
            },
          },
          sessionId,
        });
        respond(id, null);
        return;
      }
      respond(id, null);
      return;
    }
    case "internal:addSystemReminder":
    case "internal:reloadConfiguration": {
      respond(id, null);
      return;
    }
    case "internal:reloadPlugins": {
      respond(id, { plugins: [], failures: [] });
      return;
    }
    case "internal:shutdown": {
      if (env.FIXTURE_SHUTDOWN_LOG_FILE) {
        fs.appendFileSync(
          env.FIXTURE_SHUTDOWN_LOG_FILE,
          JSON.stringify({
            pid: process.pid,
            waitForBackgroundWork: params.waitForBackgroundWork,
          }) + "\n",
        );
      }
      if (env.FIXTURE_IGNORE_SHUTDOWN === "1") return;
      if (process.connected) {
        process.send(
          { kind: "response", id, result: null },
          () => process.exit(0),
        );
      } else {
        process.exit(0);
      }
      return;
    }
    default:
      respondError(id, -32601, `Method not found: ${method}`);
  }
});
