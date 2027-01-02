import { afterEach, describe, expect, it, vi } from "vitest";

import {
  defaultDaemonLogPath,
  type DaemonClientOptions,
  type LewisDaemonClient,
} from "@lewis617/lewis/host";

import { createBridgeDaemon } from "../src/bridge/bridgeDaemon.js";

interface VerifyCall {
  client: unknown;
  entry: string;
  log?: (...args: unknown[]) => void;
}

const hostState = vi.hoisted(() => ({
  options: undefined as DaemonClientOptions | undefined,
  verifyCalls: [] as VerifyCall[],
  verifyImpl: undefined as undefined | (() => Promise<string>),
}));

// Only the constructor and the identity check are replaced: every test
// injects its own fake client, and defaultDaemonLogPath stays real.
vi.mock("@lewis617/lewis/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lewis617/lewis/host")>();
  class FakeLewisDaemonClient {
    constructor(options: DaemonClientOptions = {}) {
      hostState.options = options;
    }
    onClosed(): () => void {
      return () => {};
    }
  }
  return {
    ...actual,
    LewisDaemonClient: FakeLewisDaemonClient,
    verifyDaemonIdentity: async (options: VerifyCall): Promise<string> => {
      hostState.verifyCalls.push(options);
      return await (hostState.verifyImpl ?? (async () => "matched"))();
    },
  };
});

afterEach(() => {
  hostState.options = undefined;
  hostState.verifyCalls = [];
  hostState.verifyImpl = undefined;
});

interface RecordedRequest {
  method: string;
  params: unknown;
  sessionId: string | undefined;
  options: unknown;
}

interface RecordedNotify {
  method: string;
  params: unknown;
  sessionId: string | undefined;
}

function makeFakeClient() {
  const notificationHandlers = new Map<
    string,
    Set<(params: unknown, sessionId?: string) => void>
  >();
  const closeHandlers = new Set<() => void>();
  const state = {
    ensureConnectedCalls: 0,
    disposed: 0,
    requests: [] as RecordedRequest[],
    notifies: [] as RecordedNotify[],
  };
  // Like the real client, request() connects first.
  async function ensureConnected(): Promise<void> {
    state.ensureConnectedCalls += 1;
  }
  const client = {
    ensureConnected,
    async request(
      method: string,
      params?: unknown,
      sessionId?: string,
      options?: unknown,
    ): Promise<unknown> {
      await ensureConnected();
      state.requests.push({ method, params, sessionId, options });
      return { ok: true };
    },
    notify(method: string, params?: unknown, sessionId?: string): void {
      state.notifies.push({ method, params, sessionId });
    },
    onNotification(
      method: string,
      handler: (params: unknown, sessionId?: string) => void,
    ): () => void {
      let set = notificationHandlers.get(method);
      if (!set) {
        set = new Set();
        notificationHandlers.set(method, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
    onClosed(handler: () => void): () => void {
      closeHandlers.add(handler);
      return () => {
        closeHandlers.delete(handler);
      };
    },
    dispose(): void {
      state.disposed += 1;
    },
  };
  return {
    client: client as unknown as LewisDaemonClient,
    state,
    emitClose(): void {
      for (const handler of [...closeHandlers]) handler();
    },
    emitNotification(method: string, params: unknown, sessionId?: string): void {
      for (const handler of [...(notificationHandlers.get(method) ?? [])]) {
        handler(params, sessionId);
      }
    },
  };
}

describe("createBridgeDaemon", () => {
  it("constructs the shared client with auto-start, the shared log path and no approval replay", () => {
    const log = vi.fn();
    createBridgeDaemon({
      lewisBin: "/custom/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      log,
    });
    expect(hostState.options).toMatchObject({
      socketPath: "/tmp/lewis-test.sock",
      lewisBin: "/custom/cli/bin/lewis.js",
      autoStart: true,
      daemonLogPath: defaultDaemonLogPath(),
      replayPendingApprovals: false,
      log,
    });
  });

  it("verifies the daemon identity once and reuses the verdict", async () => {
    const fake = makeFakeClient();
    const log = vi.fn();
    const daemon = createBridgeDaemon({
      lewisBin: "/custom/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      client: fake.client,
      log,
    });

    await daemon.ensureConnected();
    await daemon.ensureConnected();
    await daemon.request("listPendingPermissions");

    expect(fake.state.ensureConnectedCalls).toBe(3);
    expect(hostState.verifyCalls).toHaveLength(1);
    expect(hostState.verifyCalls[0]).toMatchObject({
      client: fake.client,
      entry: "/custom/cli/bin/lewis.js",
      log,
    });
  });

  it("re-verifies after the connection drops", async () => {
    const fake = makeFakeClient();
    const daemon = createBridgeDaemon({
      lewisBin: "/custom/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      client: fake.client,
    });

    await daemon.ensureConnected();
    fake.emitClose();
    await daemon.ensureConnected();

    expect(hostState.verifyCalls).toHaveLength(2);
  });

  it("dedupes concurrent connects while the first verification is in flight", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    hostState.verifyImpl = async () => {
      await gate;
      return "matched";
    };
    const fake = makeFakeClient();
    const daemon = createBridgeDaemon({
      lewisBin: "/custom/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      client: fake.client,
    });

    const first = daemon.ensureConnected();
    const second = daemon.ensureConnected();
    release?.();
    await Promise.all([first, second]);

    expect(hostState.verifyCalls).toHaveLength(1);
  });

  it("does not remember a verdict when verification fails", async () => {
    let attempts = 0;
    hostState.verifyImpl = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("shutdown failed");
      return "matched";
    };
    const fake = makeFakeClient();
    const daemon = createBridgeDaemon({
      lewisBin: "/custom/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      client: fake.client,
    });

    await expect(daemon.ensureConnected()).rejects.toThrow("shutdown failed");
    await daemon.ensureConnected();
    await daemon.ensureConnected();

    expect(hostState.verifyCalls).toHaveLength(2);
  });

  it("passes an explicit session on every request and notification", async () => {
    const fake = makeFakeClient();
    const daemon = createBridgeDaemon({
      lewisBin: "/custom/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      client: fake.client,
    });

    await daemon.request("initialize", { workdir: "/w" });
    await daemon.request("sendMessage", { text: "hi" }, "sess-1");
    await daemon.request("listPendingPermissions", undefined, undefined, {
      timeoutMs: 50,
    });
    daemon.notify("abortMessage", { sessionId: "sess-1" });
    daemon.notify("abortMessage", { sessionId: "sess-2" }, "sess-2");

    expect(fake.state.requests).toEqual([
      {
        method: "initialize",
        params: { workdir: "/w" },
        sessionId: "",
        options: undefined,
      },
      {
        method: "sendMessage",
        params: { text: "hi" },
        sessionId: "sess-1",
        options: undefined,
      },
      {
        method: "listPendingPermissions",
        params: undefined,
        sessionId: "",
        options: { timeoutMs: 50 },
      },
    ]);
    expect(fake.state.notifies).toEqual([
      { method: "abortMessage", params: { sessionId: "sess-1" }, sessionId: "" },
      { method: "abortMessage", params: { sessionId: "sess-2" }, sessionId: "sess-2" },
    ]);
  });

  it("delegates notifications, close handlers and dispose", async () => {
    const fake = makeFakeClient();
    const daemon = createBridgeDaemon({
      lewisBin: "/custom/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      client: fake.client,
    });

    const received: Array<[unknown, string | undefined]> = [];
    daemon.onNotification("assistantMessageAdded", (params, sessionId) => {
      received.push([params, sessionId]);
    });
    const closed = vi.fn();
    daemon.onClosed(closed);

    fake.emitNotification("assistantMessageAdded", { id: "m1" }, "sess-1");
    fake.emitClose();
    daemon.dispose();

    expect(received).toEqual([[{ id: "m1" }, "sess-1"]]);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(fake.state.disposed).toBe(1);
  });
});
