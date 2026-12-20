import { afterEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import readline from "node:readline";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DaemonClientError,
  DaemonTimeoutError,
  LewisDaemonClient,
} from "../../src/host/index.js";

interface FakeServer {
  socketPath: string;
  received: Array<Record<string, unknown>>;
  broadcast: (notification: Record<string, unknown>) => void;
  close: () => Promise<void>;
  connections: net.Socket[];
}

async function startFakeServer(dir: string): Promise<FakeServer> {
  const socketPath = path.join(dir, "daemon.sock");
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

let cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

describe("LewisDaemonClient", () => {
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

const args = process.argv.slice(2);
const socketPath = args[args.indexOf("--daemon") + 1];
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
      socketPath: path.join(dir, "daemon.sock"),
      lewisBin: bin,
      initialize: { workdir: "/repo" },
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 5000,
    });
    cleanup.push(() => client.dispose());

    const initialized = await client.connect();
    expect(initialized?.sessionId).toBe("auto-session");
    const dirs = (await client.request("listDirectories", {
      dir: "/repo",
    })) as { resolvedPath: string; dirs: string[] };
    expect(dirs).toEqual({ resolvedPath: "/repo", dirs: ["src"] });
    await expect(client.request("shutdown")).resolves.toBeNull();
    client.dispose();
  });
});
