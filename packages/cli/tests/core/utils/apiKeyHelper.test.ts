/**
 * Dynamic API key helper (`apiKeyHelper`).
 *
 * `node:child_process` is mocked: what is under test is the caching/SWR
 * contract and the credential discipline around the helper (stdout is the
 * token and never reaches a log line or error message).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import {
  setGlobalLogger,
  clearGlobalLogger,
} from "@core/utils/globalLogger.js";

const spawnMock = vi.fn();
vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

const loggerMock = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
  killed: boolean;
}

function makeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    queueMicrotask(() => child.emit("close", null, "SIGTERM"));
  });
  return child;
}

/** Make the next spawn settle with the given result. */
function respondWith(result: {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  error?: Error;
  hang?: boolean;
}): FakeChild {
  const child = makeChild();
  spawnMock.mockImplementationOnce(() => {
    if (result.hang) return child as unknown as ChildProcess;
    queueMicrotask(() => {
      if (result.stdout) child.stdout.emit("data", Buffer.from(result.stdout));
      if (result.stderr) child.stderr.emit("data", Buffer.from(result.stderr));
      if (result.error) child.emit("error", result.error);
      else
        child.emit("close", result.code === undefined ? 0 : result.code, null);
    });
    return child as unknown as ChildProcess;
  });
  return child;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const loadModule = () => import("@core/utils/apiKeyHelper.js");

describe("apiKeyHelper", () => {
  beforeEach(async () => {
    spawnMock.mockReset();
    loggerMock.debug.mockClear();
    loggerMock.info.mockClear();
    loggerMock.warn.mockClear();
    loggerMock.error.mockClear();
    setGlobalLogger(loggerMock);
    const { clearApiKeyHelperCache } = await loadModule();
    clearApiKeyHelperCache();
    delete process.env.LEWIS_API_KEY_HELPER_TTL_MS;
  });

  afterEach(async () => {
    const { clearApiKeyHelperCache } = await loadModule();
    clearApiKeyHelperCache();
    delete process.env.LEWIS_API_KEY_HELPER_TTL_MS;
    clearGlobalLogger();
    vi.useRealTimers();
  });

  it("runs the helper through the session shell and trims stdout", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    respondWith({ stdout: "  token-one \n" });

    await expect(getApiKeyFromApiKeyHelper("mint-token")).resolves.toBe(
      "token-one",
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const call = spawnMock.mock.calls[0]! as unknown[];
    expect(String((call[1] as unknown[])[1])).toContain("mint-token");
  });

  it("returns null when no command is configured", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    await expect(getApiKeyFromApiKeyHelper()).resolves.toBeNull();
    await expect(getApiKeyFromApiKeyHelper("   ")).resolves.toBeNull();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("caches a successful token and does not re-run the helper", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    respondWith({ stdout: "token-one" });

    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-one",
    );
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-one",
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("honours LEWIS_API_KEY_HELPER_TTL_MS and ignores invalid values", async () => {
    const { getApiKeyFromApiKeyHelper, calculateApiKeyHelperTtl } =
      await loadModule();
    vi.useFakeTimers({ toFake: ["Date"] });
    process.env.LEWIS_API_KEY_HELPER_TTL_MS = "1000";
    respondWith({ stdout: "token-one" });

    await getApiKeyFromApiKeyHelper("helper");
    vi.setSystemTime(Date.now() + 500);
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-one",
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);

    process.env.LEWIS_API_KEY_HELPER_TTL_MS = "not-a-number";
    expect(calculateApiKeyHelperTtl()).toBe(5 * 60 * 1000);
    process.env.LEWIS_API_KEY_HELPER_TTL_MS = "-1";
    expect(calculateApiKeyHelperTtl()).toBe(5 * 60 * 1000);
  });

  it("shares one run between concurrent cold callers", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    const child = respondWith({ hang: true });

    const a = getApiKeyFromApiKeyHelper("helper");
    const b = getApiKeyFromApiKeyHelper("helper");
    expect(spawnMock).toHaveBeenCalledTimes(1);

    await flush();
    child.stdout.emit("data", Buffer.from("shared-token"));
    child.emit("close", 0, null);

    await expect(a).resolves.toBe("shared-token");
    await expect(b).resolves.toBe("shared-token");
  });

  it("returns the stale token and refreshes once in the background after TTL", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    vi.useFakeTimers({ toFake: ["Date"] });
    respondWith({ stdout: "token-one" });
    await getApiKeyFromApiKeyHelper("helper");

    // Past the default 5-minute TTL — second run hangs so we can observe the
    // stale value being returned while the refresh is still in flight.
    const refreshChild = respondWith({ hang: true });
    vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1);

    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-one",
    );
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-one",
    );
    // Only one background run, no matter how many stale reads happen.
    expect(spawnMock).toHaveBeenCalledTimes(2);

    refreshChild.stdout.emit("data", Buffer.from("token-two"));
    refreshChild.emit("close", 0, null);
    await flush();

    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-two",
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the old token when a background refresh fails and backs off", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    vi.useFakeTimers({ toFake: ["Date"] });
    respondWith({ stdout: "token-one" });
    respondWith({ code: 1, stderr: "boom" });

    await getApiKeyFromApiKeyHelper("helper");
    vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1);

    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-one",
    );
    await flush();
    expect(spawnMock).toHaveBeenCalledTimes(2);

    // The failed refresh bumps the timestamp, so the next call is a cache hit
    // and does not hammer the broken helper.
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-one",
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(loggerMock.warn).toHaveBeenCalled();
  });

  it("reports empty stdout as an error", async () => {
    const { getApiKeyFromApiKeyHelper, ApiKeyHelperError } = await loadModule();
    respondWith({ stdout: "  \n" });

    await expect(getApiKeyFromApiKeyHelper("helper")).rejects.toMatchObject({
      name: "ApiKeyHelperError",
      kind: "empty_output",
    });
    expect(new ApiKeyHelperError("empty_output", "x").kind).toBe(
      "empty_output",
    );
  });

  it("reports a non-zero exit with exit code and stderr on the error object", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    respondWith({ stderr: "bad credentials", code: 7 });

    await expect(getApiKeyFromApiKeyHelper("helper")).rejects.toMatchObject({
      name: "ApiKeyHelperError",
      kind: "exit_code",
      exitCode: 7,
      stderr: "bad credentials",
    });
  });

  it("reports a timeout and kills the process", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    const child = respondWith({ hang: true });

    await expect(
      getApiKeyFromApiKeyHelper("helper", { timeoutMs: 20 }),
    ).rejects.toMatchObject({
      name: "ApiKeyHelperError",
      kind: "timeout",
    });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("reports a spawn failure", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    respondWith({ error: new Error("ENOENT") });

    await expect(getApiKeyFromApiKeyHelper("helper")).rejects.toMatchObject({
      name: "ApiKeyHelperError",
      kind: "spawn_failed",
    });
  });

  it("clearApiKeyHelperCache forces the next call to run the helper again", async () => {
    const { getApiKeyFromApiKeyHelper, clearApiKeyHelperCache } =
      await loadModule();
    respondWith({ stdout: "token-one" });
    respondWith({ stdout: "token-two" });

    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-one",
    );
    clearApiKeyHelperCache();
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "token-two",
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("ignores the result of an orphaned run after clear (epoch guard)", async () => {
    const { getApiKeyFromApiKeyHelper, clearApiKeyHelperCache } =
      await loadModule();
    const oldChild = respondWith({ hang: true });

    const oldRun = getApiKeyFromApiKeyHelper("helper");
    await flush();
    clearApiKeyHelperCache();

    respondWith({ stdout: "new-token" });
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "new-token",
    );

    oldChild.stdout.emit("data", Buffer.from("old-token"));
    oldChild.emit("close", 0, null);
    await oldRun;

    await expect(getApiKeyFromApiKeyHelperCachedValue()).resolves.toBe(
      "new-token",
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("invalidates the cache when the command changes", async () => {
    const { getApiKeyFromApiKeyHelper } = await loadModule();
    respondWith({ stdout: "token-a" });
    respondWith({ stdout: "token-b" });

    await expect(getApiKeyFromApiKeyHelper("command-a")).resolves.toBe(
      "token-a",
    );
    await expect(getApiKeyFromApiKeyHelper("command-b")).resolves.toBe(
      "token-b",
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("rejects helper output that is not a printable ASCII token without echoing it", async () => {
    const { getApiKeyFromApiKeyHelper, clearApiKeyHelperCache } =
      await loadModule();
    const badOutputs: Array<[string, string]> = [
      ["tok en", "whitespace"],
      ["tok\token", "whitespace"],
      ["tok\noken", "line break"],
      ["tok\u0000oken", "NUL"],
      ["tok\u0001oken", "control"],
      ["tok-é", "non-ASCII"],
    ];

    for (const [stdout, reason] of badOutputs) {
      clearApiKeyHelperCache();
      respondWith({ stdout });
      const error = await getApiKeyFromApiKeyHelper("helper").catch((e) => e);
      expect(error).toMatchObject({
        name: "ApiKeyHelperError",
        kind: "invalid_output",
      });
      expect(String(error.message)).toContain("cannot be used as an API key");
      expect(String(error.message)).toContain(reason);
      expect(String(error.message)).not.toContain("tok");
    }
  });

  it("accepts a 16384-character token and rejects longer output without echoing it", async () => {
    const {
      getApiKeyFromApiKeyHelper,
      clearApiKeyHelperCache,
      API_KEY_HELPER_MAX_TOKEN_LENGTH,
    } = await loadModule();
    const maxToken = "a".repeat(API_KEY_HELPER_MAX_TOKEN_LENGTH);
    respondWith({ stdout: maxToken });
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(maxToken);

    clearApiKeyHelperCache();
    const tooLong = "b".repeat(API_KEY_HELPER_MAX_TOKEN_LENGTH + 1);
    respondWith({ stdout: tooLong });
    const error = await getApiKeyFromApiKeyHelper("helper").catch((e) => e);
    expect(error).toMatchObject({
      name: "ApiKeyHelperError",
      kind: "invalid_output",
    });
    expect(String(error.message)).toContain(
      `${API_KEY_HELPER_MAX_TOKEN_LENGTH + 1} characters long (limit ${API_KEY_HELPER_MAX_TOKEN_LENGTH})`,
    );
    expect(String(error.message)).not.toContain(tooLong);
  });

  it("includes trimmed, 500-char-truncated stderr in errors and logs but never stdout", async () => {
    const { getApiKeyFromApiKeyHelper, API_KEY_HELPER_STDERR_MAX_LENGTH } =
      await loadModule();
    const prefix = "e".repeat(API_KEY_HELPER_STDERR_MAX_LENGTH);
    respondWith({
      stdout: "super-secret-token",
      stderr: `  ${prefix}TAIL  `,
      code: 2,
    });

    const error = await getApiKeyFromApiKeyHelper("helper").catch((e) => e);
    expect(error).toMatchObject({
      name: "ApiKeyHelperError",
      kind: "exit_code",
      exitCode: 2,
      stderr: prefix,
    });
    const message = String(error.message);
    expect(message).toContain(prefix);
    expect(message).not.toContain("TAIL");
    expect(message).not.toContain("super-secret-token");

    const logged =
      JSON.stringify(loggerMock.warn.mock.calls) +
      JSON.stringify(loggerMock.debug.mock.calls) +
      JSON.stringify(loggerMock.error.mock.calls);
    expect(logged).toContain(prefix);
    expect(logged).not.toContain("TAIL");
    expect(logged).not.toContain("super-secret-token");
  });

  it("negative-caches a cold failure so consecutive calls do not re-run the helper", async () => {
    const { getApiKeyFromApiKeyHelper, API_KEY_HELPER_FAILURE_BACKOFF_MS } =
      await loadModule();
    vi.useFakeTimers({ toFake: ["Date"] });
    respondWith({ code: 1, stderr: "boom" });
    respondWith({ stdout: "recovered-token" });

    const first = await getApiKeyFromApiKeyHelper("helper").catch((e) => e);
    expect(first).toMatchObject({
      name: "ApiKeyHelperError",
      kind: "exit_code",
      exitCode: 1,
    });
    expect(String(first.message)).toContain("boom");

    await expect(getApiKeyFromApiKeyHelper("helper")).rejects.toMatchObject({
      name: "ApiKeyHelperError",
      kind: "exit_code",
      exitCode: 1,
      stderr: "boom",
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + API_KEY_HELPER_FAILURE_BACKOFF_MS + 1);
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "recovered-token",
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("clearApiKeyHelperCache clears a negative-cached failure", async () => {
    const { getApiKeyFromApiKeyHelper, clearApiKeyHelperCache } =
      await loadModule();
    respondWith({ code: 1 });
    respondWith({ stdout: "fresh-token" });

    await expect(getApiKeyFromApiKeyHelper("helper")).rejects.toMatchObject({
      kind: "exit_code",
    });
    clearApiKeyHelperCache();
    await expect(getApiKeyFromApiKeyHelper("helper")).resolves.toBe(
      "fresh-token",
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

async function getApiKeyFromApiKeyHelperCachedValue(): Promise<string | null> {
  const { getApiKeyFromApiKeyHelperCached } = await loadModule();
  return getApiKeyFromApiKeyHelperCached();
}
