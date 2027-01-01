/**
 * Real-process integration tests for the daemon supervisor and its session
 * workers. Uses the production spawner (spawnSessionWorkerProcess) with
 * tests/fixtures/sessionWorkerFixture.mjs as the worker executable, so process
 * signals, exit codes, IPC shutdown flags and process-tree cleanup are real.
 */

import { test, expect, vi, beforeEach, afterEach } from "vitest";
import net from "node:net";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonServer } from "../../src/stdio/daemonServer.js";
import { isWindowsPipeName } from "../../src/daemon/socketPath.js";
import { daemonTestSocketPath } from "../helpers/daemonSocket.js";

const fixturePath = fileURLToPath(
  new URL("../fixtures/sessionWorkerFixture.mjs", import.meta.url),
);
const originalArgv1 = process.argv[1];

interface TestClient {
  messages: Record<string, unknown>[];
  request(
    method: string,
    params?: unknown,
    sessionId?: string,
  ): Promise<Record<string, unknown>>;
  notify(method: string, params: unknown): void;
  waitForMessage(
    predicate: (message: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

function connectClient(socketPath: string): TestClient {
  const socket = net.connect(socketPath);
  const messages: Record<string, unknown>[] = [];
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index === -1) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  });
  const ready = new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  let nextId = 1;
  const client: TestClient = {
    messages,
    async request(method, params, sessionId) {
      await ready;
      const id = nextId++;
      socket.write(
        JSON.stringify({
          id,
          method,
          ...(params !== undefined ? { params } : {}),
          ...(sessionId ? { sessionId } : {}),
        }) + "\n",
      );
      return client.waitForMessage(
        (message) =>
          message.id === id &&
          ("result" in message || "error" in message),
      );
    },
    notify(method, params) {
      socket.write(JSON.stringify({ method, params }) + "\n");
    },
    async waitForMessage(predicate) {
      let found: Record<string, unknown> | undefined;
      await vi.waitFor(() => {
        found = messages.find(predicate);
        expect(found).toBeDefined();
      });
      return found as Record<string, unknown>;
    },
    close() {
      socket.destroy();
    },
  };
  return client;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidDead(pid: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(isProcessAlive(pid)).toBe(false);
    },
    { timeout: 5000, interval: 20 },
  );
}

async function waitForPidFile(filePath: string): Promise<number> {
  await vi.waitFor(
    () => {
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.readFileSync(filePath, "utf8").trim()).not.toBe("");
    },
    { timeout: 5000, interval: 20 },
  );
  const pid = Number(fs.readFileSync(filePath, "utf8").trim());
  expect(pid).toBeGreaterThan(0);
  return pid;
}

function spawnUnrelatedProcess(): number {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore" },
  );
  child.unref();
  const pid = child.pid;
  expect(pid).toBeGreaterThan(0);
  trackedPids.add(pid as number);
  return pid as number;
}

interface InitResult {
  sessionId: string;
  workerPid: number;
}

async function initializeSession(
  server: DaemonServer,
  workdir: string,
): Promise<InitResult> {
  return (await server.handleRequest("initialize", {
    workdir,
  })) as InitResult;
}

let server: DaemonServer;
let socketPath: string;
let tempDir: string;
const clients: TestClient[] = [];
const trackedPids = new Set<number>();

beforeEach(async () => {
  process.argv[1] = fixturePath;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-worker-int-"));
  socketPath = daemonTestSocketPath("workers-real");
  server = new DaemonServer({
    socketPath,
    workerShutdownTimeoutMs: 300,
    workerTermGraceMs: 100,
  });
  await server.start();
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server.stop();
  for (const pid of trackedPids) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // best effort cleanup after a failed assertion
      }
    }
  }
  trackedPids.clear();
  vi.unstubAllEnvs();
  process.argv[1] = originalArgv1;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (!isWindowsPipeName(socketPath)) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // already gone
    }
  }
});

function track(client: TestClient): TestClient {
  clients.push(client);
  return client;
}

test("real workers: one process per session, destroy/shutdown flags, stop cleanup", async () => {
  const shutdownLog = path.join(tempDir, "shutdown.log");
  vi.stubEnv("FIXTURE_SHUTDOWN_LOG_FILE", shutdownLog);

  const s1 = await initializeSession(server, "s1");
  const s2 = await initializeSession(server, "s2");
  expect(s1.sessionId).toBe("s1");
  expect(s2.sessionId).toBe("s2");
  expect(s1.workerPid).not.toBe(s2.workerPid);
  expect(isProcessAlive(s1.workerPid)).toBe(true);
  expect(isProcessAlive(s2.workerPid)).toBe(true);
  trackedPids.add(s1.workerPid);
  trackedPids.add(s2.workerPid);

  await server.handleRequest("sendMessage", { text: "hello" }, "s1");
  await server.handleRequest("sendMessage", { text: "hello" }, "s2");

  const destroyResult = await server.handleRequest(
    "destroy",
    { removeWorktree: false },
    "s1",
  );
  expect(destroyResult).toEqual({
    worktreeRemoved: false,
    worktreeRemoval: "none",
  });
  await waitForPidDead(s1.workerPid);
  expect(isProcessAlive(s2.workerPid)).toBe(true);

  // Destroy asks the worker to wait for destroy-started background work
  // (worktree removal) before exiting; stop() does not need that wait.
  await vi.waitFor(() => {
    const lines = fs.readFileSync(shutdownLog, "utf8").trim().split("\n");
    expect(
      lines.map((line) => JSON.parse(line) as {
        pid: number;
        waitForBackgroundWork: boolean;
      }),
    ).toContainEqual({
      pid: s1.workerPid,
      waitForBackgroundWork: true,
    });
  });

  const listed = (await server.handleRequest(
    "listDaemonSessions",
    {},
  )) as { sessions: Array<{ sessionId: string }> };
  expect(listed.sessions.map((s) => s.sessionId)).toEqual(["s2"]);

  await server.stop();
  await waitForPidDead(s2.workerPid);
  const lines = fs.readFileSync(shutdownLog, "utf8").trim().split("\n");
  expect(
    lines.map((line) => JSON.parse(line) as {
      pid: number;
      waitForBackgroundWork: boolean;
    }),
  ).toContainEqual({
    pid: s2.workerPid,
    waitForBackgroundWork: false,
  });
});

test("real worker crash rejects in-flight requests and leaves the supervisor and other sessions alive", async () => {
  const s1 = await initializeSession(server, "s1");
  const s2 = await initializeSession(server, "s2");
  trackedPids.add(s1.workerPid);
  trackedPids.add(s2.workerPid);

  const hanging = server.handleRequest(
    "sendMessage",
    { text: "hang" },
    "s1",
  );
  // Both requests are queued on the same worker IPC channel in order; the
  // worker exits non-zero without replying to either pending request.
  const crashing = server.handleRequest(
    "sendMessage",
    { text: "crash" },
    "s1",
  );

  await expect(crashing).rejects.toThrow(
    /Session s1 is no longer available: session worker worker-1 exited unexpectedly \(code=7\)/,
  );
  await expect(hanging).rejects.toThrow(
    /Session s1 is no longer available: session worker worker-1 exited unexpectedly \(code=7\)/,
  );
  await waitForPidDead(s1.workerPid);
  expect(isProcessAlive(s2.workerPid)).toBe(true);

  const listed = (await server.handleRequest(
    "listDaemonSessions",
    {},
  )) as { sessions: Array<{ sessionId: string }> };
  expect(listed.sessions.map((s) => s.sessionId)).toEqual(["s2"]);
  await expect(
    server.handleRequest("sendMessage", { text: "still alive" }, "s2"),
  ).resolves.toBeNull();
  await expect(
    server.handleRequest("getSessionInfo", {}, "s1"),
  ).rejects.toThrow("Session not found: s1");

  const s3 = await initializeSession(server, "s3");
  trackedPids.add(s3.workerPid);
  expect(s3.workerPid).not.toBe(s1.workerPid);
  await expect(
    server.handleRequest("sendMessage", { text: "fresh" }, "s3"),
  ).resolves.toBeNull();
});

test("real workers: permission ids are remapped and responses resolve exactly once", async () => {
  await initializeSession(server, "s1");
  await initializeSession(server, "s2");
  const client = track(connectClient(socketPath));
  await client.request("listDaemonSessions", {});

  await server.handleRequest("sendMessage", { text: "ask" }, "s1");
  await server.handleRequest("sendMessage", { text: "ask" }, "s2");

  await vi.waitFor(() => {
    expect(
      client.messages.filter((m) => m.method === "permissionRequest"),
    ).toHaveLength(2);
  });
  const requests = client.messages.filter(
    (m) => m.method === "permissionRequest",
  ) as Array<{ sessionId: string; params: { requestId: string } }>;
  const requestIds = new Map(
    requests.map((r) => [r.sessionId, r.params.requestId]),
  );
  expect(requestIds.get("s1")).toBe("perm_1");
  expect(requestIds.get("s2")).toBe("perm_2");

  const pending = (await server.handleRequest(
    "listPendingPermissions",
    {},
  )) as {
    requests: Array<{ requestId: string; sessionId?: string }>;
  };
  expect(
    pending.requests.map((r) => [r.requestId, r.sessionId]).sort(),
  ).toEqual([
    ["perm_1", "s1"],
    ["perm_2", "s2"],
  ]);

  client.notify("permissionResponse", {
    requestId: "perm_2",
    decision: { behavior: "allow" },
  });
  await client.waitForMessage(
    (m) =>
      m.method === "permissionResolved" &&
      (m.params as { requestId?: string }).requestId === "perm_2",
  );
  // A request round-trip through the same worker/connection flushes the
  // worker's own permissionResolved echo (which the supervisor must drop), so
  // the client still sees exactly one resolution notification.
  const remainingResponse = await client.request(
    "listPendingPermissions",
    {},
  );
  expect(
    client.messages.filter(
      (m) =>
        m.method === "permissionResolved" &&
        (m.params as { requestId?: string }).requestId === "perm_2",
    ),
  ).toHaveLength(1);
  const remaining = remainingResponse.result as {
    requests: Array<{ requestId: string }>;
  };
  expect(remaining.requests.map((r) => r.requestId)).toEqual(["perm_1"]);
});

test(
  "wedged worker is force-killed after the shutdown timeout, including its process group",
  async () => {
    const grandchildPidFile = path.join(tempDir, "grandchild.pid");
    vi.stubEnv("FIXTURE_IGNORE_SHUTDOWN", "1");
    vi.stubEnv("FIXTURE_SPAWN_GRANDCHILD", "1");
    vi.stubEnv("FIXTURE_GRANDCHILD_PID_FILE", grandchildPidFile);

    const s1 = await initializeSession(server, "s1");
    trackedPids.add(s1.workerPid);
    await vi.waitFor(() => {
      expect(fs.existsSync(grandchildPidFile)).toBe(true);
    });
    const grandchildPid = Number(
      fs.readFileSync(grandchildPidFile, "utf8").trim(),
    );
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isProcessAlive(grandchildPid)).toBe(true);
    if (process.platform !== "win32") {
      trackedPids.add(grandchildPid);
    }

    await server.stop();
    await waitForPidDead(s1.workerPid);
    if (process.platform !== "win32") {
      // POSIX: the worker is a process-group leader and kill() signals the
      // whole group, so the grandchild cannot escape as an orphan.
      await waitForPidDead(grandchildPid);
    }
    // Windows: force kill uses "taskkill /T /F" (best effort, no Job Object);
    // see the documented risk in daemonServer.ts.
  },
  10000,
);

test(
  "SIGKILLed worker: supervisor reaps its process group, rejects pending and isolates the other session",
  async () => {
    vi.stubEnv("FIXTURE_SPAWN_GRANDCHILD", "1");
    const grandchildPidFile = path.join(tempDir, "grandchild-s1.pid");
    vi.stubEnv("FIXTURE_GRANDCHILD_PID_FILE", grandchildPidFile);

    const s1 = await initializeSession(server, "s1");
    trackedPids.add(s1.workerPid);
    await vi.waitFor(() => {
      expect(fs.existsSync(grandchildPidFile)).toBe(true);
      expect(fs.readFileSync(grandchildPidFile, "utf8").trim()).not.toBe("");
    });
    const grandchildPid = Number(
      fs.readFileSync(grandchildPidFile, "utf8").trim(),
    );
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isProcessAlive(grandchildPid)).toBe(true);
    if (process.platform !== "win32") trackedPids.add(grandchildPid);

    // s2 must not spawn a second grandchild that overwrites the pid file.
    vi.stubEnv("FIXTURE_SPAWN_GRANDCHILD", "0");
    const s2 = await initializeSession(server, "s2");
    trackedPids.add(s2.workerPid);

    const client = track(connectClient(socketPath));
    await client.request("listDaemonSessions", {});
    await server.handleRequest("sendMessage", { text: "ask" }, "s1");
    await client.waitForMessage(
      (m) => m.method === "permissionRequest" && m.sessionId === "s1",
    );
    const hanging = server.handleRequest(
      "sendMessage",
      { text: "hang" },
      "s1",
    );

    process.kill(s1.workerPid, "SIGKILL");

    await expect(hanging).rejects.toThrow(
      process.platform === "win32"
        ? /Session s1 is no longer available: session worker worker-1 exited unexpectedly \(code=1\)/
        : /Session s1 is no longer available: session worker worker-1 exited unexpectedly \(code=null, signal=SIGKILL\)/,
    );
    await waitForPidDead(s1.workerPid);
    if (process.platform !== "win32") {
      await waitForPidDead(grandchildPid);
    }
    await client.waitForMessage(
      (m) =>
        m.method === "permissionResolved" &&
        (m.params as { requestId?: string }).requestId === "perm_1",
    );
    const pending = (await server.handleRequest(
      "listPendingPermissions",
      {},
    )) as { requests: unknown[] };
    expect(pending.requests).toEqual([]);

    // The other session's worker and RPC routing survive untouched.
    expect(isProcessAlive(s2.workerPid)).toBe(true);
    await expect(
      server.handleRequest("sendMessage", { text: "still works" }, "s2"),
    ).resolves.toBeNull();
    const listed = (await server.handleRequest(
      "listDaemonSessions",
      {},
    )) as { sessions: Array<{ sessionId: string }> };
    expect(listed.sessions.map((s) => s.sessionId)).toEqual(["s2"]);
  },
  15000,
);

test(
  "graceful destroy reaps leftover same-group children",
  async () => {
    vi.stubEnv("FIXTURE_SPAWN_GRANDCHILD", "1");
    const grandchildPidFile = path.join(tempDir, "grandchild-destroy.pid");
    vi.stubEnv("FIXTURE_GRANDCHILD_PID_FILE", grandchildPidFile);

    const s1 = await initializeSession(server, "s1");
    trackedPids.add(s1.workerPid);
    await vi.waitFor(() => {
      expect(fs.existsSync(grandchildPidFile)).toBe(true);
      expect(fs.readFileSync(grandchildPidFile, "utf8").trim()).not.toBe("");
    });
    const grandchildPid = Number(
      fs.readFileSync(grandchildPidFile, "utf8").trim(),
    );
    if (process.platform !== "win32") trackedPids.add(grandchildPid);

    await server.handleRequest("destroy", { removeWorktree: false }, "s1");

    await waitForPidDead(s1.workerPid);
    if (process.platform !== "win32") {
      await waitForPidDead(grandchildPid);
    }
  },
  15000,
);

test(
  "retire timeout escalates SIGTERM then SIGKILL, clears pending requests and cleans up",
  async () => {
    vi.stubEnv("FIXTURE_IGNORE_SHUTDOWN", "1");
    vi.stubEnv("FIXTURE_IGNORE_SIGTERM", "1");
    const signalLog = path.join(tempDir, "signals.log");
    vi.stubEnv("FIXTURE_SIGNAL_LOG_FILE", signalLog);
    vi.stubEnv("FIXTURE_SPAWN_GRANDCHILD", "1");
    const grandchildPidFile = path.join(tempDir, "grandchild-retire.pid");
    vi.stubEnv("FIXTURE_GRANDCHILD_PID_FILE", grandchildPidFile);

    const s1 = await initializeSession(server, "s1");
    trackedPids.add(s1.workerPid);
    await vi.waitFor(() => {
      expect(fs.existsSync(grandchildPidFile)).toBe(true);
      expect(fs.readFileSync(grandchildPidFile, "utf8").trim()).not.toBe("");
    });
    const grandchildPid = Number(
      fs.readFileSync(grandchildPidFile, "utf8").trim(),
    );
    if (process.platform !== "win32") trackedPids.add(grandchildPid);

    const hanging = server
      .handleRequest("sendMessage", { text: "hang" }, "s1")
      .catch((error: unknown) => error as Error);

    await server.stop();

    await waitForPidDead(s1.workerPid);
    const rejection = (await hanging) as Error;
    expect(rejection).toBeInstanceOf(Error);
    if (process.platform === "win32") {
      // Windows has no POSIX SIGTERM/SIGKILL signal delivery: the worker is
      // force-terminated via taskkill /T /F and Node reports the child kill
      // as a SIGTERM exit. The pid is still dead (asserted above).
      expect(rejection.message).toContain(
        "exited during shutdown (code=null, signal=SIGTERM)",
      );
    } else {
      expect(rejection.message).toContain("signal=SIGKILL");
      await waitForPidDead(grandchildPid);
      const signals = fs
        .readFileSync(signalLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { signal: string; pid: number });
      expect(signals).toContainEqual({ signal: "SIGTERM", pid: s1.workerPid });
    }
  },
  15000,
);


test.skipIf(process.platform === "win32")(
  "graceful destroy reaps a setsid-escaped detached child and leaves unrelated processes alive",
  async () => {
    vi.stubEnv("FIXTURE_SPAWN_DETACHED_CHILD", "1");
    const detachedPidFile = path.join(tempDir, "detached-destroy.pid");
    vi.stubEnv("FIXTURE_DETACHED_PID_FILE", detachedPidFile);
    const unrelatedPid = spawnUnrelatedProcess();
    expect(isProcessAlive(unrelatedPid)).toBe(true);

    const s1 = await initializeSession(server, "s1");
    trackedPids.add(s1.workerPid);
    const detachedPid = await waitForPidFile(detachedPidFile);
    trackedPids.add(detachedPid);
    expect(detachedPid).not.toBe(s1.workerPid);
    expect(isProcessAlive(detachedPid)).toBe(true);
    // Node's detached child is a session/process-group leader on POSIX, so
    // this pid drives its own group rather than sharing the worker's pgid.
    expect(() => process.kill(-detachedPid, 0)).not.toThrow();

    await server.handleRequest("destroy", { removeWorktree: false }, "s1");

    await waitForPidDead(s1.workerPid);
    await waitForPidDead(detachedPid);
    expect(isProcessAlive(unrelatedPid)).toBe(true);
  },
  15000,
);

test.skipIf(process.platform === "win32")(
  "retire timeout escalates SIGTERM then SIGKILL to a detached child that ignores SIGTERM",
  async () => {
    vi.stubEnv("FIXTURE_IGNORE_SHUTDOWN", "1");
    vi.stubEnv("FIXTURE_IGNORE_SIGTERM", "1");
    const signalLog = path.join(tempDir, "signals-detached.log");
    vi.stubEnv("FIXTURE_SIGNAL_LOG_FILE", signalLog);
    vi.stubEnv("FIXTURE_SPAWN_DETACHED_CHILD", "1");
    vi.stubEnv("FIXTURE_DETACHED_IGNORE_SIGTERM", "1");
    const detachedPidFile = path.join(tempDir, "detached-retire.pid");
    vi.stubEnv("FIXTURE_DETACHED_PID_FILE", detachedPidFile);
    const unrelatedPid = spawnUnrelatedProcess();

    const s1 = await initializeSession(server, "s1");
    trackedPids.add(s1.workerPid);
    const detachedPid = await waitForPidFile(detachedPidFile);
    trackedPids.add(detachedPid);
    expect(isProcessAlive(detachedPid)).toBe(true);

    const hanging = server
      .handleRequest("sendMessage", { text: "hang" }, "s1")
      .catch((error: unknown) => error as Error);

    await server.stop();

    await waitForPidDead(s1.workerPid);
    await waitForPidDead(detachedPid);
    const rejection = (await hanging) as Error;
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection.message).toContain("signal=SIGKILL");
    expect(isProcessAlive(unrelatedPid)).toBe(true);
    const signals = fs
      .readFileSync(signalLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { signal: string; pid: number });
    expect(signals).toContainEqual({ signal: "SIGTERM", pid: s1.workerPid });
  },
  15000,
);

test.skipIf(process.platform === "win32")(
  "external SIGKILL of a worker: same-group cleanup still runs but a setsid-escaped detached child is not reaped",
  async () => {
    vi.stubEnv("FIXTURE_SPAWN_DETACHED_CHILD", "1");
    vi.stubEnv("FIXTURE_DETACHED_IGNORE_SIGTERM", "1");
    const detachedPidFile = path.join(tempDir, "detached-sigkill.pid");
    vi.stubEnv("FIXTURE_DETACHED_PID_FILE", detachedPidFile);
    const unrelatedPid = spawnUnrelatedProcess();

    const s1 = await initializeSession(server, "s1");
    trackedPids.add(s1.workerPid);
    const detachedPid = await waitForPidFile(detachedPidFile);
    trackedPids.add(detachedPid);
    expect(isProcessAlive(detachedPid)).toBe(true);

    process.kill(s1.workerPid, "SIGKILL");

    await waitForPidDead(s1.workerPid);
    // There is no periodic sampler: once the worker is SIGKILLed the detached
    // child's parent chain is reparented to init and its pid is not in the
    // same process group, so the supervisor cannot attribute it and leaves it
    // alone (aligned with CC). Same-group children are still reaped in the
    // dedicated SIGKILL test above.
    expect(isProcessAlive(detachedPid)).toBe(true);
    expect(isProcessAlive(unrelatedPid)).toBe(true);
  },
  15000,
);


test.skipIf(process.platform === "win32")(
  "token mismatch through the injected process-tree seam suppresses group/direct signals and the legacy fallback",
  async () => {
    const mismatchSocket = daemonTestSocketPath("workers-token-mismatch");
    vi.stubEnv("FIXTURE_IGNORE_SHUTDOWN", "1");
    const killSpy = vi.fn();
    const killGroupSpy = vi.fn();
    const treeServer = new DaemonServer({
      socketPath: mismatchSocket,
      workerShutdownTimeoutMs: 150,
      workerTermGraceMs: 50,
      processTree: {
        readStartToken: async () => "reused-token",
        kill: killSpy,
        killGroup: killGroupSpy,
      },
    });
    await treeServer.start();
    try {
      const s1 = (await treeServer.handleRequest("initialize", {
        workdir: "s1",
      })) as InitResult;
      trackedPids.add(s1.workerPid);
      expect(isProcessAlive(s1.workerPid)).toBe(true);

      await treeServer.stop();

      expect(killGroupSpy).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      // Signals were all suppressed, so the worker is still running; the
      // supervisor must not have fallen back to kill(-pid) or direct kill.
      expect(isProcessAlive(s1.workerPid)).toBe(true);

      process.kill(s1.workerPid, "SIGKILL");
      await waitForPidDead(s1.workerPid);
      await vi.waitFor(async () => {
        const listed = (await treeServer.handleRequest(
          "listDaemonSessions",
          {},
        )) as { sessions: unknown[] };
        expect(listed.sessions).toEqual([]);
      });
      await treeServer.stop();
      expect(killGroupSpy).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await treeServer.stop();
      if (!isWindowsPipeName(mismatchSocket)) {
        try {
          fs.unlinkSync(mismatchSocket);
        } catch {
          // already gone
        }
      }
    }
  },
  15000,
);

