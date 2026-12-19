import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DaemonRpcClient,
  DaemonRpcError,
  isWindowsPipeName,
  resolveDaemonSocket,
  windowsPipeNameFor,
} from "../src/bridge/daemonClient.js";

const tempDirs: string[] = [];
const servers: net.Server[] = [];
const clients: DaemonRpcClient[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-daemon-"));
  tempDirs.push(dir);
  return dir;
}

interface ReceivedEnvelope {
  id?: number;
  method?: string;
  params?: unknown;
  sessionId?: string;
}

function startServer(
  socketPath: string,
  onMessage: (message: ReceivedEnvelope, socket: net.Socket) => void,
): Promise<{ server: net.Server; sockets: Set<net.Socket>; received: ReceivedEnvelope[] }> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>();
    const received: ReceivedEnvelope[] = [];
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line.trim()) continue;
          const message = JSON.parse(line) as ReceivedEnvelope;
          received.push(message);
          onMessage(message, socket);
        }
      });
    });
    servers.push(server);
    server.once("error", reject);
    server.listen(socketPath, () => resolve({ server, sockets, received }));
  });
}

function defaultResponder(message: ReceivedEnvelope, socket: net.Socket): void {
  if (message.method === "echo") {
    socket.write(JSON.stringify({ id: message.id, result: message.params }) + "\n");
    return;
  }
  if (message.method === "fail") {
    socket.write(
      JSON.stringify({
        id: message.id,
        error: { code: -32001, message: "boom" },
      }) + "\n",
    );
    return;
  }
  if (message.method === "broadcast") {
    socket.write(
      JSON.stringify({ method: "ping", params: { n: 1 }, sessionId: "sess-broadcast" }) + "\n",
    );
    socket.write(JSON.stringify({ id: message.id, result: null }) + "\n");
    return;
  }
  if (message.method === "hang") {
    return; // never respond
  }
  socket.write(JSON.stringify({ id: message.id, result: null }) + "\n");
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.dispose();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("DaemonRpcClient", () => {
  it("correlates requests and dispatches notifications with sessionId", async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, "daemon.sock");
    const { received } = await startServer(socketPath, defaultResponder);
    const client = new DaemonRpcClient({ socketPath, autoStart: false });
    clients.push(client);
    const notifications: Array<{ params: unknown; sessionId?: string }> = [];
    client.onNotification("ping", (params, sessionId) => {
      notifications.push({ params, sessionId });
    });

    expect(await client.request("echo", { a: 1 }, "sess-x")).toEqual({ a: 1 });
    expect(received[0]).toMatchObject({
      method: "echo",
      params: { a: 1 },
      sessionId: "sess-x",
    });
    expect(await client.request("echo", "plain")).toBe("plain");
    expect(received[1]).not.toHaveProperty("sessionId");

    await client.request("broadcast");
    await vi.waitFor(() => expect(notifications).toHaveLength(1));
    expect(notifications[0]).toEqual({
      params: { n: 1 },
      sessionId: "sess-broadcast",
    });

    const [first, second] = await Promise.all([
      client.request("echo", "one"),
      client.request("echo", "two"),
    ]);
    expect(first).toBe("one");
    expect(second).toBe("two");
    const ids = received.map((r) => r.id).filter((id): id is number => typeof id === "number");
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("rejects a hung request after timeoutMs and keeps the connection usable", async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, "daemon.sock");
    await startServer(socketPath, defaultResponder);
    const client = new DaemonRpcClient({ socketPath, autoStart: false });
    clients.push(client);

    await expect(
      client.request("hang", undefined, undefined, { timeoutMs: 50 }),
    ).rejects.toThrow(/timed out/);
    expect(await client.request("echo", "still alive")).toBe("still alive");
  });

  it("rejects error responses with DaemonRpcError", async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, "daemon.sock");
    await startServer(socketPath, defaultResponder);
    const client = new DaemonRpcClient({ socketPath, autoStart: false });
    clients.push(client);

    await expect(client.request("fail")).rejects.toBeInstanceOf(DaemonRpcError);
    await expect(client.request("fail")).rejects.toMatchObject({
      code: -32001,
      message: "boom",
    });
  });

  it("rejects pending requests on socket close, fires onClosed and reconnects", async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, "daemon.sock");
    const { sockets, received } = await startServer(socketPath, defaultResponder);
    const client = new DaemonRpcClient({ socketPath, autoStart: false });
    clients.push(client);
    let closedCount = 0;
    client.onClosed(() => {
      closedCount += 1;
    });

    const pending = client.request("hang");
    await vi.waitFor(() => expect(received.some((r) => r.method === "hang")).toBe(true));
    for (const socket of [...sockets]) socket.destroy();

    await expect(pending).rejects.toThrow(/closed/);
    await vi.waitFor(() => expect(closedCount).toBe(1));
    expect(client.isConnected).toBe(false);

    expect(await client.request("echo", "after-reconnect")).toBe("after-reconnect");
    expect(client.isConnected).toBe(true);
  });

  it("sends client notifications over the socket", async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, "daemon.sock");
    const { received } = await startServer(socketPath, defaultResponder);
    const client = new DaemonRpcClient({ socketPath, autoStart: false });
    clients.push(client);
    await client.request("echo", "connect");
    client.notify("permissionResponse", { requestId: "p1" }, "sess-1");
    await vi.waitFor(() =>
      expect(received.some((r) => r.method === "permissionResponse")).toBe(true),
    );
    const notifyEnvelope = received.find((r) => r.method === "permissionResponse");
    expect(notifyEnvelope).toMatchObject({
      method: "permissionResponse",
      params: { requestId: "p1" },
      sessionId: "sess-1",
    });
    expect(notifyEnvelope).not.toHaveProperty("id");
  });

  it("auto-starts the daemon bin with --daemon <socket> and connects", async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, "daemon.sock");
    const scriptPath = path.join(dir, "fake-lewis.cjs");
    fs.writeFileSync(
      scriptPath,
      [
        'const net = require("node:net");',
        'const fs = require("node:fs");',
        "const socketPath = process.argv[3];",
        "const server = net.createServer((socket) => {",
        '  let buffer = "";',
        '  socket.on("data", (chunk) => {',
        "    buffer += chunk.toString('utf8');",
        '    let newline = buffer.indexOf("\\n");',
        "    while (newline >= 0) {",
        "      const line = buffer.slice(0, newline);",
        "      buffer = buffer.slice(newline + 1);",
        '      newline = buffer.indexOf("\\n");',
        "      if (!line.trim()) continue;",
        "      const msg = JSON.parse(line);",
        '      if (msg.method === "shutdown") {',
        '        socket.write(JSON.stringify({ id: msg.id, result: "bye" }) + "\\n");',
        "        setTimeout(() => process.exit(0), 50);",
        "        return;",
        "      }",
        "      if (typeof msg.id === 'number') {",
        "        socket.write(JSON.stringify({ id: msg.id, result: { method: msg.method, args: process.argv.slice(2) } }) + '\\n');",
        "      }",
        "    }",
        "  });",
        "});",
        "server.listen(socketPath);",
      ].join("\n"),
    );
    const daemonLogPath = path.join(dir, "logs", "daemon.log");
    const client = new DaemonRpcClient({
      socketPath,
      lewisBin: scriptPath,
      daemonLogPath,
      connectTimeoutMs: 5_000,
    });
    clients.push(client);

    const result = await client.request("hello", { x: 1 });
    expect(result).toEqual({
      method: "hello",
      args: ["--daemon", socketPath],
    });
    expect(fs.existsSync(socketPath)).toBe(true);

    expect(await client.request("shutdown")).toBe("bye");
    client.dispose();
  });

  it("fails clearly when the auto-started daemon exits before listening", async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, "daemon.sock");
    const scriptPath = path.join(dir, "failing-lewis.cjs");
    fs.writeFileSync(scriptPath, "process.exit(3);\n");
    const client = new DaemonRpcClient({
      socketPath,
      lewisBin: scriptPath,
      daemonLogPath: path.join(dir, "daemon.log"),
      connectTimeoutMs: 1_000,
    });
    clients.push(client);

    await expect(client.request("hello")).rejects.toThrow(/exited with code 3/);
  });
});

describe("resolveDaemonSocket", () => {
  it("uses POSIX paths verbatim", () => {
    expect(resolveDaemonSocket("linux", "/tmp/lewis.sock")).toBe("/tmp/lewis.sock");
    expect(resolveDaemonSocket("darwin", "/tmp/lewis.sock")).toBe("/tmp/lewis.sock");
  });

  it("maps the default socket to a per-user named pipe on Windows", () => {
    const defaultFile = "/home/user/.lewis/daemon.sock";
    const resolved = resolveDaemonSocket("win32", defaultFile, defaultFile);
    expect(resolved).toBe(windowsPipeNameFor(path.resolve(defaultFile)));
    expect(isWindowsPipeName(resolved)).toBe(true);
    expect(resolved.startsWith("\\\\.\\pipe\\lewis-daemon-")).toBe(true);
  });

  it("passes explicit Windows paths and existing pipe names through", () => {
    const defaultFile = "/home/user/.lewis/daemon.sock";
    expect(resolveDaemonSocket("win32", "C:\\custom\\x.sock", defaultFile)).toBe(
      "C:\\custom\\x.sock",
    );
    const pipe = "\\\\.\\pipe\\existing";
    expect(resolveDaemonSocket("win32", pipe, defaultFile)).toBe(pipe);
    expect(isWindowsPipeName(pipe)).toBe(true);
    expect(isWindowsPipeName("/tmp/x.sock")).toBe(false);
  });
});
