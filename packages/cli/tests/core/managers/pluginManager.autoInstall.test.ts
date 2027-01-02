import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PluginManager } from "@core/managers/pluginManager.js";
import { Container } from "@core/utils/container.js";
import { PluginLoader } from "@core/services/pluginLoader.js";
import { PluginManifest } from "@core/types/index.js";
import { MarketplaceService } from "@core/services/MarketplaceService.js";
import { logger } from "@core/utils/globalLogger.js";
import { onHostNotice, type HostNotice } from "@core/services/hostNotice.js";

vi.mock("@core/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@core/services/pluginLoader.js");
vi.mock("@core/services/MarketplaceService.js");
vi.mock("@core/services/GitService.js");

interface InstalledRecord {
  name: string;
  marketplace: string;
  cachePath: string;
  version?: string;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("PluginManager Auto-install", () => {
  let pluginManager: PluginManager;
  let container: Container;
  const workdir = "/test/workdir";
  const pluginId = "test-plugin@official";
  let mockConfigurationService: {
    getMergedEnabledPlugins: ReturnType<typeof vi.fn>;
    removeEnabledPlugin: ReturnType<typeof vi.fn>;
  };
  let notices: HostNotice[];
  let unsubscribeNotice: (() => void) | undefined;

  function mockMarketplace(opts: {
    installedPlugins: InstalledRecord[];
    knownMarketplaces?: { name: string; source?: unknown }[];
    installPlugin?: ReturnType<typeof vi.fn>;
    updateMarketplace?: ReturnType<typeof vi.fn>;
    loadMarketplaceManifest?: ReturnType<typeof vi.fn>;
  }) {
    const installPlugin = opts.installPlugin ?? vi.fn().mockResolvedValue({});
    const updateMarketplace =
      opts.updateMarketplace ?? vi.fn().mockResolvedValue(0);
    const loadMarketplaceManifest =
      opts.loadMarketplaceManifest ??
      vi.fn().mockResolvedValue({ plugins: [{ name: "test-plugin" }] });
    const getInstalledPlugins = vi
      .fn()
      .mockImplementation(async () => ({ plugins: opts.installedPlugins }));
    vi.mocked(MarketplaceService).mockImplementation(function () {
      return {
        getInstalledPlugins,
        listMarketplaces: vi
          .fn()
          .mockResolvedValue(opts.knownMarketplaces ?? []),
        installPlugin,
        updateMarketplace,
        loadMarketplaceManifest,
        getMarketplacePath: vi.fn().mockReturnValue("/marketplace/path"),
        refreshMarketplaces: vi.fn().mockResolvedValue(undefined),
      } as unknown as MarketplaceService;
    });
    return { installPlugin, updateMarketplace, loadMarketplaceManifest };
  }

  beforeEach(() => {
    // `reset` 而不是 `clear`：各用例给 `PluginLoader.loadManifest` 装的返回值
    // 不能被下一个用例捡到 —— 内置插件（默认开）也会走 `loadSinglePlugin`，
    // 泄漏的 manifest 会让它被注册成上一个用例的名字。
    vi.resetAllMocks();

    notices = [];
    unsubscribeNotice = onHostNotice((notice) => notices.push(notice));

    mockConfigurationService = {
      getMergedEnabledPlugins: vi.fn().mockReturnValue({}),
      removeEnabledPlugin: vi.fn().mockResolvedValue(undefined),
    };

    container = new Container();
    container.register(
      "ConfigurationService",
      mockConfigurationService as unknown as Record<string, unknown>,
    );

    pluginManager = new PluginManager(container, {
      workdir,
    });
  });

  afterEach(() => {
    unsubscribeNotice?.();
    unsubscribeNotice = undefined;
  });

  it("does not await a slow marketplace refresh when a missing plugin needs a clone", async () => {
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      [pluginId]: true,
    });
    const installedPlugins: InstalledRecord[] = [];
    const update = deferred<number>();
    const installError = new Error("git pull timed out");
    const mockInstallPlugin = vi.fn().mockRejectedValue(installError);
    const { updateMarketplace } = mockMarketplace({
      installedPlugins,
      knownMarketplaces: [
        { name: "official", source: { source: "github", repo: "test/repo" } },
      ],
      updateMarketplace: vi.fn().mockReturnValue(update.promise),
      loadMarketplaceManifest: vi
        .fn()
        .mockRejectedValue(new Error("Marketplace not cloned yet")),
      installPlugin: mockInstallPlugin,
    });

    // Startup must resolve even though the marketplace clone never settles.
    // (If loadPlugins awaited it, this test would time out instead.)
    await pluginManager.loadPlugins([]);
    expect(pluginManager.getPlugins()).toHaveLength(0);

    await vi.waitFor(() => {
      expect(updateMarketplace).toHaveBeenCalledWith("official");
    });
    expect(mockInstallPlugin).not.toHaveBeenCalled();
    expect(notices.map((notice) => notice.kind)).toContain(
      "pluginAutoInstalling",
    );

    // Let the background chain settle with a failure so no work leaks across tests.
    update.resolve(0);
    await vi.waitFor(() => {
      expect(mockInstallPlugin).toHaveBeenCalledWith(pluginId);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(`Failed to auto-install plugin ${pluginId}:`),
        installError,
      );
    });
  });

  it("installs a missing plugin in the background, reloads plugins, and notifies", async () => {
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      [pluginId]: true,
    });
    const installedPlugins: InstalledRecord[] = [];
    const install = deferred();
    const installCalled = deferred();
    const mockInstallPlugin = vi.fn().mockImplementation(() => {
      installCalled.resolve();
      return install.promise;
    });
    mockMarketplace({
      installedPlugins,
      knownMarketplaces: [{ name: "official" }],
      installPlugin: mockInstallPlugin,
    });
    vi.mocked(PluginLoader.loadManifest).mockResolvedValue({
      name: "test-plugin",
      version: "1.0.0",
      description: "desc",
    } as PluginManifest);
    vi.mocked(PluginLoader.loadSkills).mockResolvedValue([]);
    const reloadSpy = vi.spyOn(pluginManager, "reloadAllPlugins");

    await pluginManager.loadPlugins([]);
    expect(pluginManager.getPlugins()).toHaveLength(0);
    expect(notices.map((notice) => notice.kind)).toEqual([
      "pluginAutoInstalling",
    ]);

    await installCalled.promise;
    expect(mockInstallPlugin).toHaveBeenCalledWith(pluginId);
    expect(pluginManager.getPlugins()).toHaveLength(0);

    installedPlugins.push({
      name: "test-plugin",
      marketplace: "official",
      cachePath: "/path/to/test-plugin",
      version: "1.0.0",
    });
    install.resolve();

    await vi.waitFor(() => {
      expect(pluginManager.getPlugin("test-plugin")).toBeDefined();
    });
    expect(reloadSpy).toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining(`Auto-installing missing plugin: ${pluginId}`),
    );
    await vi.waitFor(() => {
      expect(notices.map((notice) => notice.kind)).toEqual([
        "pluginAutoInstalling",
        "pluginAutoInstalled",
      ]);
    });
    expect(notices[1].message).toContain("已在后台安装并加载插件");
    expect(notices[1].message).toContain(pluginId);
  });

  it("keeps startup alive when the background clone/pull fails", async () => {
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      [pluginId]: true,
    });
    const installedPlugins: InstalledRecord[] = [];
    const mockInstallPlugin = vi
      .fn()
      .mockRejectedValue(new Error("Network error"));
    mockMarketplace({
      installedPlugins,
      knownMarketplaces: [
        { name: "official", source: { source: "github", repo: "test/repo" } },
      ],
      updateMarketplace: vi
        .fn()
        .mockRejectedValue(new Error("Git operation timed out after 120s")),
      loadMarketplaceManifest: vi
        .fn()
        .mockRejectedValue(new Error("Marketplace not cloned yet")),
      installPlugin: mockInstallPlugin,
    });
    const reloadSpy = vi.spyOn(pluginManager, "reloadAllPlugins");

    await expect(pluginManager.loadPlugins([])).resolves.toEqual([]);

    await vi.waitFor(() => {
      expect(mockInstallPlugin).toHaveBeenCalledWith(pluginId);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(`Failed to auto-install plugin ${pluginId}:`),
        expect.any(Error),
      );
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Failed to clone/update marketplace official"),
    );
    expect(pluginManager.getPlugins()).toHaveLength(0);
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(notices.map((notice) => notice.kind)).toEqual([
      "pluginAutoInstalling",
    ]);
  });

  it("keeps the installed-plugin fast path synchronous and silent", async () => {
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      [pluginId]: true,
    });
    const installedPlugins: InstalledRecord[] = [
      {
        name: "test-plugin",
        marketplace: "official",
        cachePath: "/path/to/test-plugin",
        version: "1.0.0",
      },
    ];
    const { installPlugin, updateMarketplace } = mockMarketplace({
      installedPlugins,
      knownMarketplaces: [{ name: "official" }],
    });
    vi.mocked(PluginLoader.loadManifest).mockResolvedValue({
      name: "test-plugin",
      version: "1.0.0",
      description: "desc",
    } as PluginManifest);
    vi.mocked(PluginLoader.loadSkills).mockResolvedValue([]);
    const reloadSpy = vi.spyOn(pluginManager, "reloadAllPlugins");

    await pluginManager.loadPlugins([]);

    expect(pluginManager.getPlugin("test-plugin")).toBeDefined();
    expect(installPlugin).not.toHaveBeenCalled();
    expect(updateMarketplace).not.toHaveBeenCalled();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(notices).toHaveLength(0);
  });

  it("should NOT auto-install if marketplace is unknown", async () => {
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      "test-plugin@unknown": true,
    });
    const { installPlugin, updateMarketplace } = mockMarketplace({
      installedPlugins: [],
      knownMarketplaces: [{ name: "official" }],
    });

    await pluginManager.loadPlugins([]);

    expect(installPlugin).not.toHaveBeenCalled();
    expect(updateMarketplace).not.toHaveBeenCalled();
    expect(pluginManager.getPlugins()).toHaveLength(0);
    expect(notices).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `marketplace unknown is unknown. Skipping auto-install.`,
      ),
    );
  });

  it("should skip installPlugin and remove stale enabledPlugin when plugin missing from marketplace manifest", async () => {
    const staleId = "stale-plugin@official";
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      [staleId]: true,
    });
    const { installPlugin } = mockMarketplace({
      installedPlugins: [],
      knownMarketplaces: [
        { name: "official", source: { source: "github", repo: "test/repo" } },
      ],
      loadMarketplaceManifest: vi.fn().mockResolvedValue({
        plugins: [{ name: "other-plugin" }], // stale-plugin NOT in manifest
      }),
    });

    await pluginManager.loadPlugins([]);

    expect(installPlugin).not.toHaveBeenCalled();
    expect(mockConfigurationService.removeEnabledPlugin).toHaveBeenCalledWith(
      workdir,
      "user",
      staleId,
    );
    expect(notices).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "no longer exists in marketplace official. Removing from enabledPlugins",
      ),
    );
  });

  it("should fall through to background installPlugin when manifest read fails", async () => {
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      [pluginId]: true,
    });
    const installedPlugins: InstalledRecord[] = [];
    const mockInstallPlugin = vi.fn().mockImplementation(async () => {
      installedPlugins.push({
        name: "test-plugin",
        marketplace: "official",
        cachePath: "/path/to/test-plugin",
      });
    });
    const { updateMarketplace } = mockMarketplace({
      installedPlugins,
      knownMarketplaces: [
        { name: "official", source: { source: "github", repo: "test/repo" } },
      ],
      loadMarketplaceManifest: vi
        .fn()
        .mockRejectedValue(new Error("Marketplace not cloned yet")),
      installPlugin: mockInstallPlugin,
    });
    vi.mocked(PluginLoader.loadManifest).mockResolvedValue({
      name: "test-plugin",
      version: "1.0.0",
      description: "desc",
    } as PluginManifest);
    vi.mocked(PluginLoader.loadSkills).mockResolvedValue([]);

    await pluginManager.loadPlugins([]);

    await vi.waitFor(() => {
      expect(updateMarketplace).toHaveBeenCalledWith("official");
      expect(mockInstallPlugin).toHaveBeenCalledWith(pluginId);
      expect(pluginManager.getPlugin("test-plugin")).toBeDefined();
    });
  });

  it("does not reload or notify when disposed during a background install", async () => {
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      [pluginId]: true,
    });
    const installedPlugins: InstalledRecord[] = [];
    const install = deferred();
    const installCalled = deferred();
    const mockInstallPlugin = vi.fn().mockImplementation(() => {
      installCalled.resolve();
      return install.promise;
    });
    mockMarketplace({
      installedPlugins,
      knownMarketplaces: [{ name: "official" }],
      installPlugin: mockInstallPlugin,
    });
    vi.mocked(PluginLoader.loadManifest).mockResolvedValue({
      name: "test-plugin",
      version: "1.0.0",
      description: "desc",
    } as PluginManifest);
    vi.mocked(PluginLoader.loadSkills).mockResolvedValue([]);
    const reloadSpy = vi.spyOn(pluginManager, "reloadAllPlugins");

    await pluginManager.loadPlugins([]);
    await installCalled.promise;
    const running = (
      pluginManager as unknown as {
        autoInstallRunning: Promise<void> | null;
      }
    ).autoInstallRunning;

    pluginManager.dispose();
    installedPlugins.push({
      name: "test-plugin",
      marketplace: "official",
      cachePath: "/path/to/test-plugin",
      version: "1.0.0",
    });
    install.resolve();
    await running;

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(pluginManager.getPlugin("test-plugin")).toBeUndefined();
    expect(notices.map((notice) => notice.kind)).toEqual([
      "pluginAutoInstalling",
    ]);
  });

  it("skips reloadAllPlugins after dispose", async () => {
    pluginManager.dispose();

    await expect(pluginManager.reloadAllPlugins()).resolves.toEqual({
      plugins: [],
      failures: [],
    });
    expect(PluginLoader.loadManifest).not.toHaveBeenCalled();
  });

  it("should remove stale enabledPlugin when installPlugin fails with 'not found in marketplace'", async () => {
    const staleId = "stale-plugin@official";
    mockConfigurationService.getMergedEnabledPlugins.mockReturnValue({
      [staleId]: true,
    });
    const mockInstallPlugin = vi
      .fn()
      .mockRejectedValue(
        new Error("Plugin stale-plugin not found in marketplace official"),
      );
    mockMarketplace({
      installedPlugins: [],
      knownMarketplaces: [
        { name: "official", source: { source: "github", repo: "test/repo" } },
      ],
      loadMarketplaceManifest: vi.fn().mockResolvedValue({
        plugins: [{ name: "stale-plugin" }],
      }),
      installPlugin: mockInstallPlugin,
    });

    await pluginManager.loadPlugins([]);

    await vi.waitFor(() => {
      expect(mockInstallPlugin).toHaveBeenCalledWith(staleId);
      expect(
        mockConfigurationService.removeEnabledPlugin,
      ).toHaveBeenCalledWith(workdir, "user", staleId);
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "no longer found in marketplace. Removing from enabledPlugins",
      ),
    );
  });
});
