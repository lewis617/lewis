import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Container } from "@core/utils/container.js";
import {
  SubagentManager,
  subagentWatcherOptions,
} from "@core/managers/subagentManager.js";
import { FileWatcherService, type FileWatchEvent } from "@core/services/fileWatcher.js";
import {
  buildAgentListingAnnouncement,
  collectAgentListingState,
} from "@core/utils/agentListing.js";
import { createAttachmentBlock } from "@core/utils/attachmentBlocks.js";
import type { Message } from "@core/types/messaging.js";
import type { SubagentConfiguration } from "@core/utils/subagentParser.js";

vi.mock("@core/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const { unlinkMock, loadMock, rootsMock } = vi.hoisted(() => ({
  unlinkMock: vi.fn(),
  loadMock: vi.fn(),
  rootsMock: vi.fn(),
}));

vi.mock("fs/promises", async () => {
  const actual = await vi.importActual<typeof import("fs/promises")>(
    "fs/promises",
  );
  return { ...actual, unlink: unlinkMock };
});

// Keep the real ignore matchers, replace only the watcher class with a double
// whose callbacks the tests fire by hand.
vi.mock("@core/services/fileWatcher.js", async () => {
  const actual = await vi.importActual<
    typeof import("@core/services/fileWatcher.js")
  >("@core/services/fileWatcher.js");
  return { ...actual, FileWatcherService: vi.fn() };
});

vi.mock("@core/utils/subagentParser.js", async () => {
  const actual = await vi.importActual<
    typeof import("@core/utils/subagentParser.js")
  >("@core/utils/subagentParser.js");
  return {
    ...actual,
    loadSubagentConfigurations: loadMock,
    findSubagentByName: vi.fn(),
    getSubagentDirectoryRoots: rootsMock,
  };
});

type WatcherCallback = (event: FileWatchEvent) => void;

describe("SubagentManager agents directory hot reload", () => {
  let tempBase: string;
  let projectDir: string;
  let userDir: string;
  let roots: {
    project: { lewis: string; claude: string };
    user: { lewis: string; claude: string };
  };
  let disk: { configs: SubagentConfiguration[] };
  let managers: SubagentManager[];
  let watchCallbacks: Map<string, WatcherCallback>;
  let mockWatcher: {
    watchFile: ReturnType<typeof vi.fn>;
    unwatchFile: ReturnType<typeof vi.fn>;
    cleanup: ReturnType<typeof vi.fn>;
  };

  function agent(
    name: string,
    description = name + " does things",
    scope: SubagentConfiguration["scope"] = "project",
  ): SubagentConfiguration {
    return {
      name,
      description,
      systemPrompt: "Prompt",
      filePath: path.join(roots.project.lewis, name + ".md"),
      scope,
      priority: scope === "user" ? 2 : 1,
    };
  }

  function emit(root: string, event: FileWatchEvent): void {
    const callback = watchCallbacks.get(root);
    expect(callback).toBeDefined();
    callback!(event);
  }

  function announce(
    messages: Message[],
    configs: SubagentConfiguration[],
  ) {
    return buildAgentListingAnnouncement(
      collectAgentListingState(messages),
      configs,
    );
  }

  function pushListing(
    messages: Message[],
    draft: NonNullable<ReturnType<typeof buildAgentListingAnnouncement>>,
  ): void {
    messages.push({
      id: "m" + messages.length,
      role: "user",
      timestamp: "2026-10-01T00:00:00.000Z",
      isMeta: true,
      blocks: [createAttachmentBlock(draft.kind, draft.payload, draft.rendered)],
    });
  }

  async function createManager(
    options: { watch?: boolean; probeMs?: number } = {},
  ): Promise<SubagentManager> {
    const container = new Container();
    container.register("ConfigurationService", {
      getMergedEnv: vi.fn().mockReturnValue({}),
      resolveModelConfig: vi.fn().mockReturnValue({ model: "main-model" }),
    } as never);
    const manager = new SubagentManager(container, {
      workdir: projectDir,
      stream: false,
      watch: options.watch ?? true,
      watchProbeIntervalMs: options.probeMs ?? 2000,
    });
    managers.push(manager);
    await manager.initialize();
    return manager;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-watch-"));
    projectDir = path.join(tempBase, "project");
    userDir = path.join(tempBase, "home");
    roots = {
      project: {
        lewis: path.join(projectDir, ".lewis", "agents"),
        claude: path.join(projectDir, ".claude", "agents"),
      },
      user: {
        lewis: path.join(userDir, ".lewis", "agents"),
        claude: path.join(userDir, ".claude", "agents"),
      },
    };
    fs.mkdirSync(roots.project.lewis, { recursive: true });
    fs.mkdirSync(roots.project.claude, { recursive: true });
    fs.mkdirSync(roots.user.lewis, { recursive: true });
    fs.mkdirSync(roots.user.claude, { recursive: true });

    disk = { configs: [] };
    managers = [];
    watchCallbacks = new Map();
    mockWatcher = {
      watchFile: vi.fn(async (root: string, callback: WatcherCallback) => {
        watchCallbacks.set(root, callback);
      }),
      unwatchFile: vi.fn(async (root: string) => {
        watchCallbacks.delete(root);
      }),
      cleanup: vi.fn(async () => {
        watchCallbacks.clear();
      }),
    };
    vi.mocked(FileWatcherService).mockImplementation(function () {
      return mockWatcher;
    } as unknown as typeof FileWatcherService);

    rootsMock.mockImplementation(() => roots);
    loadMock.mockImplementation(async () =>
      disk.configs.map((config) => ({ ...config })),
    );
    unlinkMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    for (const manager of managers) {
      await manager.destroy();
    }
    managers = [];
    vi.useRealTimers();
    fs.rmSync(tempBase, { recursive: true, force: true });
  });

  it("watches every user and project agents directory by default", async () => {
    disk.configs = [agent("alpha")];
    await createManager();

    expect(FileWatcherService).toHaveBeenCalledTimes(1);
    expect(mockWatcher.watchFile).toHaveBeenCalledTimes(4);
    expect(mockWatcher.watchFile).toHaveBeenCalledWith(
      roots.project.lewis,
      expect.any(Function),
    );
    expect(mockWatcher.watchFile).toHaveBeenCalledWith(
      roots.project.claude,
      expect.any(Function),
    );
    expect(mockWatcher.watchFile).toHaveBeenCalledWith(
      roots.user.lewis,
      expect.any(Function),
    );
    expect(mockWatcher.watchFile).toHaveBeenCalledWith(
      roots.user.claude,
      expect.any(Function),
    );
  });

  it("watcher options stay shallow and ignore dot-prefixed scratch entries", () => {
    const options = subagentWatcherOptions();
    expect(options.depth).toBe(2);
    const ignored = options.ignored ?? [];
    const isIgnored = (filePath: string) =>
      ignored.some((matcher) =>
        typeof matcher === "function"
          ? matcher(filePath)
          : matcher instanceof RegExp
            ? matcher.test(filePath)
            : matcher === filePath,
      );
    expect(isIgnored(path.join(roots.project.lewis, ".hidden.md"))).toBe(true);
    expect(isIgnored(path.join(roots.project.lewis, "alpha.md"))).toBe(false);
  });

  it("create: debounced refresh makes the next listing announcement carry a new hash", async () => {
    vi.useFakeTimers();
    disk.configs = [agent("alpha")];
    const manager = await createManager();
    const messages: Message[] = [];
    const first = buildAgentListingAnnouncement(
      null,
      manager.getConfigurations(),
    )!;
    expect(first).not.toBeNull();
    pushListing(messages, first);

    disk.configs = [agent("alpha"), agent("beta")];
    emit(roots.project.lewis, {
      type: "create",
      path: path.join(roots.project.lewis, "beta.md"),
      timestamp: Date.now(),
    });

    // Debounced: no rescan inside the coalescing window.
    expect(loadMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(299);
    expect(loadMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(loadMock).toHaveBeenCalledTimes(2);
    expect(manager.getConfigurations().map((c) => c.name)).toEqual([
      "alpha",
      "beta",
    ]);

    const next = announce(messages, manager.getConfigurations());
    expect(next).not.toBeNull();
    // Delta, not a full re-send: only the created subagent is named.
    expect(next!.payload.isInitial).toBe(false);
    expect(next!.payload.addedTypes).toEqual(["beta"]);
    expect(next!.payload.removedTypes).toEqual([]);
    expect(next!.rendered).toContain("- beta: beta does things");
    expect(next!.rendered).not.toContain("- alpha:");
  });

  it("change: an edited .md file yields a new listing hash on the next turn", async () => {
    vi.useFakeTimers();
    disk.configs = [agent("alpha", "alpha v1 description")];
    const manager = await createManager();
    const messages: Message[] = [];
    const first = buildAgentListingAnnouncement(
      null,
      manager.getConfigurations(),
    )!;
    pushListing(messages, first);

    disk.configs = [agent("alpha", "alpha v2 description")];
    emit(roots.user.lewis, {
      type: "change",
      path: path.join(roots.user.lewis, "alpha.md"),
      timestamp: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(300);

    expect(loadMock).toHaveBeenCalledTimes(2);
    const next = announce(messages, manager.getConfigurations());
    expect(next).not.toBeNull();
    expect(next!.payload.isInitial).toBe(false);
    expect(next!.payload.addedTypes).toEqual(["alpha"]);
    expect(next!.payload.digests[0]).not.toBe(first.payload.digests[0]);
    expect(next!.rendered).toContain("alpha v2 description");
    expect(next!.rendered).not.toContain("alpha v1 description");
  });

  it("delete: a removed .md file drops out of the listing on the next turn", async () => {
    vi.useFakeTimers();
    disk.configs = [agent("alpha"), agent("beta")];
    const manager = await createManager();
    const messages: Message[] = [];
    const first = buildAgentListingAnnouncement(
      null,
      manager.getConfigurations(),
    )!;
    pushListing(messages, first);

    disk.configs = [agent("alpha")];
    emit(roots.project.lewis, {
      type: "delete",
      path: path.join(roots.project.lewis, "beta.md"),
      timestamp: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(300);

    expect(loadMock).toHaveBeenCalledTimes(2);
    expect(manager.getConfigurations().map((c) => c.name)).toEqual(["alpha"]);
    const next = announce(messages, manager.getConfigurations());
    expect(next).not.toBeNull();
    expect(next!.payload.isInitial).toBe(false);
    expect(next!.payload.addedTypes).toEqual([]);
    expect(next!.payload.removedTypes).toEqual(["beta"]);
    expect(next!.rendered).not.toContain("- beta:");
  });

  it("no change: a rescan with the same set produces no new attachment", async () => {
    vi.useFakeTimers();
    disk.configs = [agent("alpha")];
    const manager = await createManager();
    const messages: Message[] = [];
    const first = buildAgentListingAnnouncement(
      null,
      manager.getConfigurations(),
    )!;
    pushListing(messages, first);

    emit(roots.project.lewis, {
      type: "change",
      path: path.join(roots.project.lewis, "alpha.md"),
      timestamp: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(300);

    expect(loadMock).toHaveBeenCalledTimes(2);
    expect(announce(messages, manager.getConfigurations())).toBeNull();
  });

  it("ignores non-markdown events and coalesces a burst into one rescan", async () => {
    vi.useFakeTimers();
    disk.configs = [agent("alpha")];
    const manager = await createManager();

    emit(roots.project.lewis, {
      type: "change",
      path: path.join(roots.project.lewis, "notes.txt"),
      timestamp: Date.now(),
    });
    emit(roots.project.lewis, {
      type: "rename",
      path: path.join(roots.project.lewis, "ignored.md"),
      timestamp: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(loadMock).toHaveBeenCalledTimes(1);

    disk.configs = [agent("alpha"), agent("beta"), agent("gamma")];
    for (const name of ["beta", "gamma"]) {
      emit(roots.project.lewis, {
        type: "create",
        path: path.join(roots.project.lewis, name + ".md"),
        timestamp: Date.now(),
      });
    }
    await vi.advanceTimersByTimeAsync(299);
    expect(loadMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(loadMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(loadMock).toHaveBeenCalledTimes(2);
    expect(manager.getConfigurations().map((c) => c.name)).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
  });

  it("preserves plugin agents and ordering across a watcher refresh", async () => {
    vi.useFakeTimers();
    disk.configs = [agent("alpha")];
    const manager = await createManager();
    manager.registerPluginAgents("my-plugin", [
      { ...agent("helper"), scope: "plugin", priority: 2, filePath: "/plugin/helper.md" },
    ]);

    disk.configs = [agent("alpha"), agent("beta")];
    emit(roots.project.lewis, {
      type: "create",
      path: path.join(roots.project.lewis, "beta.md"),
      timestamp: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(300);

    expect(manager.getConfigurations().map((c) => c.name)).toEqual([
      "alpha",
      "beta",
      "my-plugin:helper",
    ]);
  });

  it("does not create or attach a watcher when watching is disabled", async () => {
    disk.configs = [agent("alpha")];
    await createManager({ watch: false });

    expect(FileWatcherService).not.toHaveBeenCalled();
    expect(mockWatcher.watchFile).not.toHaveBeenCalled();
    expect(loadMock).toHaveBeenCalledTimes(1);
  });

  it("dispose releases the watcher and later events no longer trigger refreshes", async () => {
    vi.useFakeTimers();
    disk.configs = [agent("alpha")];
    const manager = await createManager();
    const callback = watchCallbacks.get(roots.project.lewis);
    expect(callback).toBeDefined();

    await manager.destroy();
    expect(mockWatcher.cleanup).toHaveBeenCalledTimes(1);

    disk.configs = [agent("alpha"), agent("beta")];
    callback!({
      type: "create",
      path: path.join(roots.project.lewis, "beta.md"),
      timestamp: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(1000);

    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(manager.getConfigurations().map((c) => c.name)).toEqual(["alpha"]);
  });

  it("attaches a root that was missing at startup once it appears", async () => {
    vi.useFakeTimers();
    fs.rmSync(roots.project.lewis, { recursive: true, force: true });
    disk.configs = [];
    const manager = await createManager({ probeMs: 2000 });

    expect(mockWatcher.watchFile).not.toHaveBeenCalledWith(
      roots.project.lewis,
      expect.any(Function),
    );
    expect(mockWatcher.watchFile).toHaveBeenCalledWith(
      roots.project.claude,
      expect.any(Function),
    );

    fs.mkdirSync(roots.project.lewis, { recursive: true });
    disk.configs = [agent("later")];
    await vi.advanceTimersByTimeAsync(2000);

    expect(mockWatcher.watchFile).toHaveBeenCalledWith(
      roots.project.lewis,
      expect.any(Function),
    );
    await vi.advanceTimersByTimeAsync(300);
    expect(manager.getConfigurations().map((c) => c.name)).toEqual(["later"]);

    disk.configs = [agent("later"), agent("after")];
    emit(roots.project.lewis, {
      type: "create",
      path: path.join(roots.project.lewis, "after.md"),
      timestamp: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(manager.getConfigurations().map((c) => c.name)).toEqual([
      "after",
      "later",
    ]);
  });

  it("re-attaches a watched root that is deleted and recreated", async () => {
    vi.useFakeTimers();
    disk.configs = [agent("alpha")];
    const manager = await createManager();

    fs.rmSync(roots.project.lewis, { recursive: true, force: true });
    disk.configs = [];
    emit(roots.project.lewis, {
      type: "delete",
      path: roots.project.lewis,
      timestamp: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(manager.getConfigurations()).toEqual([]);
    expect(mockWatcher.unwatchFile).toHaveBeenCalledWith(roots.project.lewis);

    fs.mkdirSync(roots.project.lewis, { recursive: true });
    disk.configs = [agent("reborn")];
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(300);

    expect(mockWatcher.watchFile).toHaveBeenCalledWith(
      roots.project.lewis,
      expect.any(Function),
    );
    expect(manager.getConfigurations().map((c) => c.name)).toEqual(["reborn"]);
  });

  it("serializes refreshConfigurations with deleteSubagent", async () => {
    disk.configs = [agent("alpha"), agent("beta")];
    const manager = await createManager({ watch: false });

    let releaseScan!: () => void;
    const scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    loadMock.mockImplementationOnce(async () => {
      await scanGate;
      return [agent("alpha"), agent("gamma")];
    });

    const refreshPromise = manager.refreshConfigurations();
    const deletePromise = manager.deleteSubagent("alpha");
    await new Promise((resolve) => setImmediate(resolve));
    expect(unlinkMock).not.toHaveBeenCalled();

    releaseScan();
    await refreshPromise;
    await expect(deletePromise).resolves.toBe(true);
    expect(unlinkMock).toHaveBeenCalledWith(agent("alpha").filePath);
    expect(manager.getConfigurations().map((c) => c.name)).toEqual(["gamma"]);
  });
});
