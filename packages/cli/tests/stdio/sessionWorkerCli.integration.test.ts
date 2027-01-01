/**
 * Smoke tests for the real CLI entry point in --session-worker mode
 * (src/index.ts -> daemon-cli.ts -> SessionWorkerHost over Node IPC).
 * Unlike the fixture integration tests, this exercises the actual worker
 * bootstrap and process exit path.
 */

import { test, expect, vi, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const srcIndex = path.join(packageRoot, "src", "index.ts");

interface WorkerCli {
  child: ChildProcess;
  stderr: string[];
  sendRequest(
    id: number,
    method: string,
    params?: unknown,
  ): Promise<Record<string, unknown>>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const children: ChildProcess[] = [];

function spawnWorkerCli(
  envOverrides: NodeJS.ProcessEnv = {},
): WorkerCli {
  const stderr: string[] = [];
  const child = spawn(
    process.execPath,
    ["--import", "tsx", srcIndex, "--session-worker"],
    {
      cwd: packageRoot,
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  children.push(child);
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr.push(chunk.toString());
  });
  const messages: Record<string, unknown>[] = [];
  child.on("message", (message) => {
    if (message && typeof message === "object") {
      messages.push(message as Record<string, unknown>);
    }
  });
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    stderr,
    async sendRequest(id, method, params) {
      child.send({
        kind: "request",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
      let response: Record<string, unknown> | undefined;
      await vi.waitFor(
        () => {
          response = messages.find(
            (message) =>
              message.kind === "response" &&
              message.id === id &&
              ("result" in message || "error" in message),
          );
          expect(response).toBeDefined();
        },
        { timeout: 15000, interval: 20 },
      );
      return response as Record<string, unknown>;
    },
    exited,
  };
}

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }
});

test(
  "internal:shutdown replies, then exits 0",
  async () => {
    const worker = spawnWorkerCli();
    const ready = await worker.sendRequest(
      1,
      "internal:reloadConfiguration",
    );
    expect(ready).toEqual({ kind: "response", id: 1, result: null });

    const shutdown = await worker.sendRequest(2, "internal:shutdown", {
      waitForBackgroundWork: true,
    });
    expect(shutdown).toEqual({ kind: "response", id: 2, result: null });
    const exit = await worker.exited;
    expect(exit).toEqual({ code: 0, signal: null });
  },
  20000,
);

test(
  "disconnect from the supervisor triggers cleanup and exits 0",
  async () => {
    const worker = spawnWorkerCli();
    const ready = await worker.sendRequest(1, "internal:reloadPlugins");
    expect(ready).toEqual({
      kind: "response",
      id: 1,
      result: { plugins: [], failures: [] },
    });

    worker.child.disconnect();
    const exit = await worker.exited;
    expect(exit).toEqual({ code: 0, signal: null });
  },
  20000,
);

test.skipIf(process.platform === "win32")(
  "SIGTERM triggers worker shutdown and exits 0",
  async () => {
    const worker = spawnWorkerCli();
    const ready = await worker.sendRequest(1, "internal:reloadPlugins");
    expect(ready).toEqual({
      kind: "response",
      id: 1,
      result: { plugins: [], failures: [] },
    });

    worker.child.kill("SIGTERM");
    const exit = await worker.exited;
    expect(exit).toEqual({ code: 0, signal: null });
  },
  20000,
);
