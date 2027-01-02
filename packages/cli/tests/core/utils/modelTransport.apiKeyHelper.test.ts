/**
 * Transport integration for `apiKeyHelper`: per-request token resolution,
 * Bearer / x-api-key headers, the single 401 refresh retry, and priority
 * (explicit apiKey > helper).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import { OpenAIClient } from "@core/utils/openaiClient.js";
import { AnthropicMessagesClient } from "@core/utils/anthropicMessagesClient.js";
import {
  setGlobalLogger,
  clearGlobalLogger,
} from "@core/utils/globalLogger.js";
import { createMockLogger } from "./mockLogger.js";

const spawnMock = vi.fn();
vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

const loggerMock = createMockLogger();

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
  killed: boolean;
}

function respondWith(result: {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  error?: Error;
}): void {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = vi.fn();
  spawnMock.mockImplementationOnce(() => {
    queueMicrotask(() => {
      if (result.stdout) child.stdout.emit("data", Buffer.from(result.stdout));
      if (result.stderr) child.stderr.emit("data", Buffer.from(result.stderr));
      if (result.error) child.emit("error", result.error);
      else
        child.emit("close", result.code === undefined ? 0 : result.code, null);
    });
    return child as unknown as ChildProcess;
  });
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 401 ? "Unauthorized" : "OK",
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const loadHelper = () => import("@core/utils/apiKeyHelper.js");

describe("modelTransport apiKeyHelper integration", () => {
  beforeEach(async () => {
    spawnMock.mockReset();
    loggerMock.warn.mockClear();
    loggerMock.error.mockClear();
    loggerMock.info.mockClear();
    loggerMock.debug.mockClear();
    setGlobalLogger(loggerMock);
    const { clearApiKeyHelperCache } = await loadHelper();
    clearApiKeyHelperCache();
  });

  afterEach(async () => {
    const { clearApiKeyHelperCache } = await loadHelper();
    clearApiKeyHelperCache();
    clearGlobalLogger();
    vi.restoreAllMocks();
  });

  it("resolves the token per request and caches it across requests", async () => {
    respondWith({ stdout: "helper-token" });
    const sentHeaders: Record<string, string>[] = [];
    const mockFetch = vi.fn(async (_url: string, init: RequestInit) => {
      sentHeaders.push(init.headers as Record<string, string>);
      return jsonResponse({ id: "c1", choices: [] });
    });

    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKeyHelper: "mint-token",
      fetch: mockFetch,
    });

    await client.chat.completions.create({
      model: "m",
      messages: [],
    });
    await client.chat.completions.create({
      model: "m",
      messages: [],
    });

    expect(sentHeaders).toHaveLength(2);
    expect(sentHeaders[0]!.Authorization).toBe("Bearer helper-token");
    expect(sentHeaders[0]!["x-api-key"]).toBeUndefined();
    // The helper ran once (cache hit on the second request).
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("sends the helper token as both Bearer and x-api-key on /messages", async () => {
    respondWith({ stdout: "helper-token" });
    let captured: Record<string, string> = {};
    const mockFetch = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init.headers as Record<string, string>;
      return jsonResponse({ content: [] });
    });

    const client = new AnthropicMessagesClient({
      baseURL: "https://gateway.example/v1",
      apiKeyHelper: "mint-token",
      // A stale static header must not mask the freshly minted token.
      defaultHeaders: {
        Authorization: "Bearer stale",
        "x-api-key": "stale",
      },
      fetch: mockFetch,
    });

    await client.messages.create({
      model: "claude-opus-4-5",
      messages: [],
      max_tokens: 1,
    });

    expect(captured.Authorization).toBe("Bearer helper-token");
    expect(captured["x-api-key"]).toBe("helper-token");
    expect(captured["anthropic-version"]).toBe("2023-06-01");
  });

  it("uses Bearer only for /responses", async () => {
    respondWith({ stdout: "helper-token" });
    let captured: Record<string, string> = {};
    const mockFetch = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init.headers as Record<string, string>;
      return jsonResponse({ id: "r1", output: [] });
    });

    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKeyHelper: "mint-token",
      fetch: mockFetch,
    });

    await client.responses.create({ model: "m", input: "hi" });

    expect(captured.Authorization).toBe("Bearer helper-token");
    expect(captured["x-api-key"]).toBeUndefined();
  });

  it("clears the cache and retries immediately once on a 401", async () => {
    respondWith({ stdout: "expired-token" });
    respondWith({ stdout: "fresh-token" });
    const sentHeaders: Record<string, string>[] = [];
    const mockFetch = vi
      .fn()
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        sentHeaders.push(init.headers as Record<string, string>);
        return jsonResponse({ error: "expired" }, 401);
      })
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        sentHeaders.push(init.headers as Record<string, string>);
        return jsonResponse({ id: "c1", choices: [] });
      });

    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKeyHelper: "mint-token",
      fetch: mockFetch,
    });

    const started = Date.now();
    await client.chat.completions.create({ model: "m", messages: [] });
    const elapsed = Date.now() - started;

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(sentHeaders[0]!.Authorization).toBe("Bearer expired-token");
    expect(sentHeaders[1]!.Authorization).toBe("Bearer fresh-token");
    expect(spawnMock).toHaveBeenCalledTimes(2);
    // The 401 retry is immediate — no backoff delay.
    expect(elapsed).toBeLessThan(500);
  });

  it("stops after a second 401 instead of retrying forever", async () => {
    respondWith({ stdout: "token-one" });
    respondWith({ stdout: "token-two" });
    const mockFetch = vi.fn(async () => jsonResponse({ error: "nope" }, 401));

    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKeyHelper: "mint-token",
      fetch: mockFetch,
    });

    await expect(
      client.chat.completions.create({ model: "m", messages: [] }),
    ).rejects.toMatchObject({ status: 401 });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the existing non-retried 401 behaviour without a helper", async () => {
    let captured: Record<string, string> = {};
    const mockFetch = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init.headers as Record<string, string>;
      return jsonResponse({ error: "unauthorized" }, 401);
    });

    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKey: "static-key",
      fetch: mockFetch,
    });

    await expect(
      client.chat.completions.create({ model: "m", messages: [] }),
    ).rejects.toMatchObject({ status: 401 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(captured.Authorization).toBe("Bearer static-key");
  });

  it("lets an explicit apiKey win over apiKeyHelper", async () => {
    respondWith({ stdout: "helper-token" });
    let captured: Record<string, string> = {};
    const mockFetch = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init.headers as Record<string, string>;
      return jsonResponse({ id: "c1", choices: [] });
    });

    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKey: "explicit-key",
      apiKeyHelper: "mint-token",
      fetch: mockFetch,
    });

    await client.chat.completions.create({ model: "m", messages: [] });

    expect(captured.Authorization).toBe("Bearer explicit-key");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("fails the request with the helper error when the helper cannot mint a token", async () => {
    respondWith({
      stdout: "secret-token",
      stderr: "gateway login expired",
      code: 4,
    });
    const mockFetch = vi.fn();

    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKeyHelper: "mint-token",
      fetch: mockFetch,
    });

    const error = await client.chat.completions
      .create({ model: "m", messages: [] })
      .catch((e) => e);
    expect(error).toMatchObject({
      name: "ApiKeyHelperError",
      kind: "exit_code",
    });
    expect(String(error.message)).toContain("gateway login expired");
    expect(String(error.message)).not.toContain("secret-token");
    expect(mockFetch).not.toHaveBeenCalled();
    expect(JSON.stringify(loggerMock.error.mock.calls)).toContain(
      "gateway login expired",
    );
    expect(JSON.stringify(loggerMock.error.mock.calls)).not.toContain(
      "secret-token",
    );
  });

  it("does not clear the helper cache or retry on 401 when an explicit apiKey suppressed the helper", async () => {
    const { getApiKeyFromApiKeyHelper, getApiKeyFromApiKeyHelperCached } =
      await loadHelper();
    respondWith({ stdout: "cached-helper-token" });
    await expect(getApiKeyFromApiKeyHelper("mint-token")).resolves.toBe(
      "cached-helper-token",
    );
    spawnMock.mockClear();

    let captured: Record<string, string> = {};
    const mockFetch = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init.headers as Record<string, string>;
      return jsonResponse({ error: "unauthorized" }, 401);
    });
    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKey: "explicit-key",
      apiKeyHelper: "mint-token",
      fetch: mockFetch,
    });

    await expect(
      client.chat.completions.create({ model: "m", messages: [] }),
    ).rejects.toMatchObject({ status: 401 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(captured.Authorization).toBe("Bearer explicit-key");
    expect(spawnMock).not.toHaveBeenCalled();
    expect(getApiKeyFromApiKeyHelperCached()).toBe("cached-helper-token");
  });

  it("does not re-fork a failing helper on the next request during the failure backoff", async () => {
    respondWith({ stderr: "mint failed", code: 1 });
    const mockFetch = vi.fn();
    const client = new OpenAIClient({
      baseURL: "https://gateway.example/v1",
      apiKeyHelper: "mint-token",
      fetch: mockFetch,
    });

    await expect(
      client.chat.completions.create({ model: "m", messages: [] }),
    ).rejects.toMatchObject({ name: "ApiKeyHelperError", kind: "exit_code" });
    await expect(
      client.chat.completions.create({ model: "m", messages: [] }),
    ).rejects.toMatchObject({ name: "ApiKeyHelperError", kind: "exit_code" });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
