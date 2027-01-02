import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import net from "node:net";
import readline from "node:readline";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  DaemonClientError,
  DaemonTimeoutError,
  LewisDaemonClient,
  verifyDaemonIdentity,
} from "../../src/host/index.js";
import { windowsPipeNameFor } from "../../src/daemon/socketPath.js";

// Auto-starting clients launch the daemon on the managed node runtime; pin it to
// the test runner so no test downloads a runtime (or needs ~/.lewis/runtime).
const DAEMON_ENV = { ...process.env, LEWIS_NODE: process.execPath };

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** A CLI package whose identity is [version] + sha256([bundle]). */
function writeCliPackage(dir: string, version: string, bundle: string): string {
  mkdirSync(path.join(dir, "bin"), { recursive: true });
  mkdirSync(path.join(dir, "dist", "bundle"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
  writeFileSync(path.join(dir, "bin", "lewis.js"), "#!/usr/bin/env node\n");
  writeFileSync(path.join(dir, "dist", "bundle", "lewis.mjs"), bundle);
  return path.join(dir, "bin", "lewis.js");
}

interface FakeServer {
  socketPath: string;
  received: Array<Record<string, unknown>>;
  broadcast: (notification: Record<string, unknown>) => void;
  close: () => Promise<void>;
  connections: net.Socket[];
}

function socketPathForPlatform(platform: NodeJS.Platform, dir: string): string {
  const socketFilePath = path.join(dir, "daemon.sock");
  return platform === "win32"
    ? windowsPipeNameFor(socketFilePath)
    : socketFilePath;
}

function socketPathFor(dir: string): string {
  return socketPathForPlatform(process.platform, dir);
}

async function startFakeServer(dir: string): Promise<FakeServer> {
  const socketPath = socketPathFor(dir);
  const received: Array<Record<string, unknown>> = [];
  const connections: net.Socket[] = [];
  const server = net.createServer((socket) => {
    connections.push(socket);
    const reply = (message: Record<string, unknown>) => {
      socket.write(JSON.stringify(message) + "\n");
    };
    const rl = readline.createInterface({ input: socket });
    rl.on("line", (line) => {
      const message = JSON.parse(line) as Record<string, unknown>;
      received.push(message);
      const id = message.id;
      if (id === undefined) return;
      const method = message.method;
      if (method === "initialize") {
        reply({
          id,
          result: {
            sessionId: "sess-1",
            currentWorkdir: "/repo",
            sessionCwd: "/repo",
            workspaceRoot: "/repo",
            permissionMode: "default",
            latestTotalTokens: 0,
          },
        });
      } else if (method === "listPendingPermissions") {
        reply({
          id,
          result: {
            requests: [
              {
                requestId: "perm-1",
                sessionId: "sess-1",
                context: { toolName: "Bash" },
              },
            ],
          },
        });
      } else if (method === "fail") {
        reply({ id, error: { code: -32601, message: "no such method" } });
      } else if (method === "hang") {
        // Deliberately never answers.
      } else {
        reply({ id, result: { echoed: message.params ?? null } });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    received,
    connections,
    broadcast: (notification) => {
      for (const socket of connections) {
        if (!socket.destroyed) {
          socket.write(JSON.stringify(notification) + "\n");
        }
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of connections) socket.destroy();
        server.close(() => resolve());
      }),
  };
}


const FAKE_LIFECYCLE_DAEMON = "import net from \"node:net\";\nimport readline from \"node:readline\";\nimport fs from \"node:fs\";\nimport path from \"node:path\";\n\nconst args = process.argv.slice(2);\nconst socketPath = args[args.indexOf(\"--daemon\") + 1];\nconst dir = __LEWIS_TEST_DIR__;\nconst spawnLog = path.join(dir, \"spawns.log\");\nconst initLog = path.join(dir, \"initialize.log\");\nconst identityPath = path.join(dir, \"identity.json\");\nconst noInfo = path.join(dir, \"no-info\");\nconst ignoreShutdown = path.join(dir, \"ignore-shutdown\");\nfs.appendFileSync(spawnLog, process.pid + \"\\n\");\nlet identity = null;\ntry { identity = JSON.parse(fs.readFileSync(identityPath, \"utf8\")); } catch {}\nif (identity && typeof identity === \"object\") identity = { ...identity, pid: process.pid };\nconst sockets = new Set();\nconst server = net.createServer((socket) => {\n  sockets.add(socket);\n  socket.on(\"close\", () => sockets.delete(socket));\n  const send = (payload) => {\n    if (!socket.destroyed) socket.write(JSON.stringify(payload) + \"\\n\");\n  };\n  const rl = readline.createInterface({ input: socket });\n  rl.on(\"line\", (line) => {\n    const message = JSON.parse(line);\n    if (message.id === undefined) return;\n    const id = message.id;\n    if (message.method === \"initialize\") {\n      fs.appendFileSync(initLog, JSON.stringify(message.params || {}) + \"\\n\");\n      const sid = (message.params && message.params.restoreSessionId) || \"sess-1\";\n      send({ id, result: { sessionId: sid, currentWorkdir: \"/repo\", sessionCwd: \"/repo\", workspaceRoot: \"/repo\", permissionMode: \"default\", latestTotalTokens: 0 } });\n    } else if (message.method === \"listPendingPermissions\") {\n      send({ id, result: { requests: [] } });\n    } else if (message.method === \"getDaemonInfo\") {\n      if (fs.existsSync(noInfo) || !identity) {\n        send({ id, error: { code: -32601, message: \"Method not found: getDaemonInfo\" } });\n      } else {\n        send({ id, result: identity });\n      }\n    } else if (message.method === \"shutdown\") {\n      if (fs.existsSync(ignoreShutdown)) return;\n      for (const s of sockets) s.destroy();\n      server.close(() => {\n        try { fs.unlinkSync(socketPath); } catch {}\n        process.exit(0);\n      });\n    } else {\n      send({ id, result: { echoed: message.params ?? null } });\n    }\n  });\n});\nserver.listen(socketPath);\n";

function writeLifecycleDaemon(dir: string): string {
  const bin = path.join(dir, "fake-daemon.mjs");
  const source = FAKE_LIFECYCLE_DAEMON.replace(
    "__LEWIS_TEST_DIR__",
    () => JSON.stringify(dir),
  );
  writeFileSync(bin, source);
  return bin;
}

function writeDaemonIdentity(
  dir: string,
  identity: { version: string; buildId?: string },
): void {
  writeFileSync(path.join(dir, "identity.json"), JSON.stringify(identity));
}

function readDaemonPids(dir: string): number[] {
  try {
    return readFileSync(path.join(dir, "spawns.log"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

function readInitializeParams(dir: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path.join(dir, "initialize.log"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function stopLifecycleDaemons(dir: string): void {
  for (const pid of readDaemonPids(dir)) {
    if (pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}

let cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

describe("LewisDaemonClient", () => {
  it("derives Windows named-pipe addresses and POSIX file sockets for test dirs", () => {
    const dir = path.join(tmpdir(), "lewis-host-client-socket-path");
    const prefix = "\\\\.\\pipe\\lewis-daemon-";
    const windowsPipe = socketPathForPlatform("win32", dir);
    expect(windowsPipe.startsWith(prefix)).toBe(true);
    expect(windowsPipe.slice(prefix.length)).toMatch(/^[0-9a-f]{32}$/);
    expect(windowsPipe).toBe(
      windowsPipeNameFor(path.join(dir, "daemon.sock")),
    );

    const posixPath = path.join(dir, "daemon.sock");
    expect(socketPathForPlatform("linux", dir)).toBe(posixPath);
    expect(socketPathForPlatform("darwin", dir)).toBe(posixPath);
  });

  it("connects, initializes, dispatches notifications and replays approvals", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-"));
    const server = await startFakeServer(dir);
    cleanup.push(() => server.close());
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const client = new LewisDaemonClient({
      socketPath: server.socketPath,
      autoStart: false,
      initialize: { workdir: "/repo" },
    });
    cleanup.push(() => client.dispose());

    const loading = vi.fn();
    const hostNotice = vi.fn();
    const permissionRequest = vi.fn();
    const notThisSession = vi.fn();
    client.onNotification("loadingChange", loading);
    client.onNotification("loadingChange", (params, sessionId) => {
      if (sessionId === "other-session") notThisSession(params, sessionId);
    });
    client.onGlobalNotification("hostNotice", hostNotice);
    client.onNotification("permissionRequest", permissionRequest);

    const initialized = await client.connect();
    expect(initialized?.sessionId).toBe("sess-1");
    expect(client.currentSessionId).toBe("sess-1");
    expect(client.isConnected).toBe(true);
    expect(client.initialization?.currentWorkdir).toBe("/repo");

    expect(server.received[0]).toMatchObject({
      method: "initialize",
      params: { workdir: "/repo" },
    });
    await vi.waitFor(() =>
      expect(permissionRequest).toHaveBeenCalledWith(
        { requestId: "perm-1", context: { toolName: "Bash" } },
        "sess-1",
      ),
    );

    server.broadcast({
      method: "loadingChange",
      params: { loading: true },
      sessionId: "sess-1",
    });
    server.broadcast({ method: "hostNotice", params: { level: "info" } });
    await vi.waitFor(() => {
      expect(loading).toHaveBeenCalledWith({ loading: true }, "sess-1");
      expect(hostNotice).toHaveBeenCalledWith({ level: "info" }, undefined);
    });
    expect(notThisSession).not.toHaveBeenCalled();

    await expect(client.request("echo", { value: 1 }, "sess-2")).resolves.toEqual(
      { echoed: { value: 1 } },
    );
    expect(server.received.at(-1)).toMatchObject({
      method: "echo",
      sessionId: "sess-2",
      params: { value: 1 },
    });

    await expect(client.request("fail")).rejects.toMatchObject({
      name: "DaemonClientError",
      code: -32601,
      message: "no such method",
    });
    expect(new DaemonClientError("x", 1).code).toBe(1);

    await expect(
      client.request("hang", {}, undefined, { timeoutMs: 30 }),
    ).rejects.toBeInstanceOf(DaemonTimeoutError);
  });

  it("rejects in-flight requests and fires close handlers when the socket drops", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-close-"));
    const server = await startFakeServer(dir);
    cleanup.push(() => server.close());
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const client = new LewisDaemonClient({
      socketPath: server.socketPath,
      autoStart: false,
      replayPendingApprovals: false,
    });
    cleanup.push(() => client.dispose());
    const closed = vi.fn();
    client.onClosed(closed);

    await client.ensureConnected();
    const pending = client.request("hang");
    await vi.waitFor(() =>
      expect(server.received.some((m) => m.method === "hang")).toBe(true),
    );
    client.disconnect();

    await expect(pending).rejects.toThrow("Connection to lewis daemon closed");
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
  });

  it("auto-starts a daemon process when the socket is missing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-start-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, "fake-daemon.mjs");
    writeFileSync(
      bin,
      `import net from "node:net";
import readline from "node:readline";
import fs from "node:fs";

const args = process.argv.slice(2);
const socketPath = args[args.indexOf("--daemon") + 1];
fs.writeFileSync(${JSON.stringify(path.join(dir, "cwd.txt"))}, process.cwd());
const server = net.createServer((socket) => {
  const rl = readline.createInterface({ input: socket });
  rl.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    const send = (payload) => socket.write(JSON.stringify(payload) + "\\n");
    if (message.method === "initialize") {
      send({
        id: message.id,
        result: {
          sessionId: "auto-session",
          currentWorkdir: "/repo",
          sessionCwd: "/repo",
          workspaceRoot: "/repo",
          permissionMode: "default",
          latestTotalTokens: 0,
        },
      });
    } else if (message.method === "listPendingPermissions") {
      send({ id: message.id, result: { requests: [] } });
    } else if (message.method === "listDirectories") {
      send({ id: message.id, result: { resolvedPath: "/repo", dirs: ["src"] } });
    } else if (message.method === "shutdown") {
      send({ id: message.id, result: null });
      socket.end();
      server.close(() => process.exit(0));
    } else {
      send({ id: message.id, result: null });
    }
  });
});
server.listen(socketPath);
`,
    );

    const client = new LewisDaemonClient({
      socketPath: socketPathFor(dir),
      lewisBin: bin,
      initialize: { workdir: "/repo" },
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
    });
    cleanup.push(() => client.dispose());

    const initialized = await client.connect();
    expect(initialized?.sessionId).toBe("auto-session");
    // The resident daemon must not inherit the host's cwd (under the installed
    // Electron app that is the install directory, which a live process's cwd keeps
    // locked on Windows and breaks the next install); it is anchored at home.
    expect(readFileSync(path.join(dir, "cwd.txt"), "utf8")).toBe(homedir());
    const dirs = (await client.request("listDirectories", {
      dir: "/repo",
    })) as { resolvedPath: string; dirs: string[] };
    expect(dirs).toEqual({ resolvedPath: "/repo", dirs: ["src"] });
    await expect(client.request("shutdown")).resolves.toBeNull();
    client.dispose();
  });

  it("reports daemon identity via getDaemonInfo and treats a legacy daemon as unknown", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-info-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => stopLifecycleDaemons(dir));
    writeDaemonIdentity(dir, { version: "1.2.3", buildId: "build-abc" });
    const client = new LewisDaemonClient({
      socketPath: socketPathFor(dir),
      lewisBin: writeLifecycleDaemon(dir),
      initialize: { workdir: "/repo" },
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
    });
    cleanup.push(() => client.dispose());

    await client.connect();
    const info = await client.getDaemonInfo();
    expect(info).toEqual({
      version: "1.2.3",
      buildId: "build-abc",
      pid: readDaemonPids(dir)[0],
    });

    const legacyDir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-legacy-"));
    cleanup.push(() => rmSync(legacyDir, { recursive: true, force: true }));
    cleanup.push(() => stopLifecycleDaemons(legacyDir));
    writeFileSync(path.join(legacyDir, "no-info"), "");
    const legacy = new LewisDaemonClient({
      socketPath: socketPathFor(legacyDir),
      lewisBin: writeLifecycleDaemon(legacyDir),
      initialize: { workdir: "/repo" },
      daemonLogPath: path.join(legacyDir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
    });
    cleanup.push(() => legacy.dispose());

    await legacy.connect();
    await expect(legacy.getDaemonInfo()).resolves.toBeUndefined();
  });

  it("restartDaemon shuts the daemon down, respawns it, reconnects and suppresses close handlers", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-restart-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => stopLifecycleDaemons(dir));
    writeDaemonIdentity(dir, { version: "1.2.3", buildId: "build-abc" });
    const log = vi.fn();
    const client = new LewisDaemonClient({
      socketPath: socketPathFor(dir),
      lewisBin: writeLifecycleDaemon(dir),
      initialize: { workdir: "/repo" },
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
      log,
    });
    cleanup.push(() => client.dispose());
    const closed = vi.fn();
    client.onClosed(closed);

    const initialized = await client.connect();
    expect(initialized?.sessionId).toBe("sess-1");
    const oldPid = readDaemonPids(dir)[0];

    const restarted = await client.restartDaemon({
      shutdownTimeoutMs: 1000,
      waitTimeoutMs: 5000,
      killWaitTimeoutMs: 1000,
      pollIntervalMs: 20,
    });

    const pids = readDaemonPids(dir);
    expect(pids).toHaveLength(2);
    expect(pids[1]).not.toBe(oldPid);
    expect(restarted).toEqual({
      version: "1.2.3",
      buildId: "build-abc",
      pid: pids[1],
    });
    expect(client.isConnected).toBe(true);
    expect(client.currentSessionId).toBe("sess-1");
    expect(closed).not.toHaveBeenCalled();
    const initParams = readInitializeParams(dir);
    expect(initParams).toHaveLength(2);
    expect(initParams[1].restoreSessionId).toBe("sess-1");
    await expect(client.request("echo", { ok: 1 })).resolves.toEqual({
      echoed: { ok: 1 },
    });
    await vi.waitFor(() => {
      expect(() => process.kill(oldPid, 0)).toThrow();
    });
  });

  it("restartDaemon replaces a legacy daemon that has no getDaemonInfo method", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-restart-legacy-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => stopLifecycleDaemons(dir));
    writeFileSync(path.join(dir, "no-info"), "");
    const client = new LewisDaemonClient({
      socketPath: socketPathFor(dir),
      lewisBin: writeLifecycleDaemon(dir),
      initialize: { workdir: "/repo" },
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
    });
    cleanup.push(() => client.dispose());

    await client.connect();
    const oldPid = readDaemonPids(dir)[0];
    const restarted = await client.restartDaemon({
      shutdownTimeoutMs: 1000,
      waitTimeoutMs: 5000,
      killWaitTimeoutMs: 1000,
      pollIntervalMs: 20,
    });

    expect(restarted).toBeUndefined();
    const pids = readDaemonPids(dir);
    expect(pids).toHaveLength(2);
    expect(pids[1]).not.toBe(oldPid);
    expect(client.isConnected).toBe(true);
    await expect(client.request("echo", { ok: 2 })).resolves.toEqual({
      echoed: { ok: 2 },
    });
  });

  it("fails once when the daemon ignores shutdown and has no pid, without respawning", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-restart-fail-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => stopLifecycleDaemons(dir));
    writeFileSync(path.join(dir, "no-info"), "");
    writeFileSync(path.join(dir, "ignore-shutdown"), "");
    const log = vi.fn();
    const client = new LewisDaemonClient({
      socketPath: socketPathFor(dir),
      lewisBin: writeLifecycleDaemon(dir),
      initialize: { workdir: "/repo" },
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
      log,
    });
    cleanup.push(() => client.dispose());
    const closed = vi.fn();
    client.onClosed(closed);

    await client.connect();
    await expect(
      client.restartDaemon({
        shutdownTimeoutMs: 100,
        waitTimeoutMs: 250,
        killWaitTimeoutMs: 100,
        pollIntervalMs: 20,
      }),
    ).rejects.toThrow("Timed out waiting for lewis daemon");
    expect(readDaemonPids(dir)).toHaveLength(1);
    expect(
      log.mock.calls.filter((call) => call[0] === "restarting lewis daemon"),
    ).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
  });

  it("coalesces concurrent restartDaemon calls into a single restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-restart-concurrent-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => stopLifecycleDaemons(dir));
    writeDaemonIdentity(dir, { version: "1.2.3", buildId: "build-abc" });
    const client = new LewisDaemonClient({
      socketPath: socketPathFor(dir),
      lewisBin: writeLifecycleDaemon(dir),
      initialize: { workdir: "/repo" },
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
    });
    cleanup.push(() => client.dispose());

    await client.connect();
    const options = {
      shutdownTimeoutMs: 1000,
      waitTimeoutMs: 5000,
      killWaitTimeoutMs: 1000,
      pollIntervalMs: 20,
    };
    const [first, second] = await Promise.all([
      client.restartDaemon(options),
      client.restartDaemon(options),
    ]);

    expect(readDaemonPids(dir)).toHaveLength(2);
    expect(first).toEqual(second);
    expect(first?.pid).toBe(readDaemonPids(dir)[1]);
  });

  it("verifyDaemonIdentity accepts a daemon that runs the same CLI build", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-verify-match-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => stopLifecycleDaemons(dir));
    const bundle = "bundle-v2";
    writeDaemonIdentity(dir, { version: "1.2.3", buildId: sha256Hex(bundle) });
    const entry = writeCliPackage(path.join(dir, "cli"), "1.2.3", bundle);
    const client = new LewisDaemonClient({
      socketPath: socketPathFor(dir),
      lewisBin: writeLifecycleDaemon(dir),
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
    });
    cleanup.push(() => client.dispose());

    await client.connect();
    const log = vi.fn();
    await expect(
      verifyDaemonIdentity({ client, entry, log }),
    ).resolves.toBe("matched");
    expect(readDaemonPids(dir)).toHaveLength(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("verifyDaemonIdentity restarts a stale daemon once and then gives up", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lewis-host-client-verify-stale-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => stopLifecycleDaemons(dir));
    // The fake daemon keeps reporting this identity even after a restart.
    writeDaemonIdentity(dir, { version: "1.0.0", buildId: "stale" });
    const entry = writeCliPackage(path.join(dir, "cli"), "1.2.3", "bundle-v2");
    const client = new LewisDaemonClient({
      socketPath: socketPathFor(dir),
      lewisBin: writeLifecycleDaemon(dir),
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
      env: DAEMON_ENV,
    });
    cleanup.push(() => client.dispose());

    await client.connect();
    const log = vi.fn();
    await expect(
      verifyDaemonIdentity({ client, entry, log }),
    ).resolves.toBe("still-mismatched");
    // Exactly one restart: the new daemon is rejoined, not spawned forever.
    expect(readDaemonPids(dir)).toHaveLength(2);
    expect(String(log.mock.calls[0][0])).toContain(
      "identity mismatch (daemon: 1.0.0/stale, expected: 1.2.3/" +
        sha256Hex("bundle-v2") +
        "); restarting once",
    );
    expect(String(log.mock.calls[1][0])).toContain(
      "still mismatched after restart (got 1.0.0/stale",
    );
  });
});
