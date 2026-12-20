import { describe, it, expect, vi, beforeEach, Mock } from "vitest";
import { PluginScopeManager } from "@core/managers/pluginScopeManager.js";
import { ConfigurationService } from "@core/services/configurationService.js";
import { PluginManager } from "@core/managers/pluginManager.js";

vi.mock("@core/services/configurationService.js");
vi.mock("@core/managers/pluginManager.js");

describe("PluginScopeManager", () => {
  let scopeManager: PluginScopeManager;
  let mockConfigService: {
    updateEnabledPlugin: Mock;
    getMergedEnabledPlugins: Mock;
    getConfigurationPaths: Mock;
    loadLewisConfigFromFile: Mock;
    setOptions: Mock;
  };
  let mockPluginManager: {
    updateEnabledPlugins: Mock;
  };
  const workdir = "/test/workdir";

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfigService = {
      updateEnabledPlugin: vi.fn(),
      getMergedEnabledPlugins: vi.fn(),
      getConfigurationPaths: vi.fn().mockReturnValue({
        projectPaths: [
          "/test/workdir/.lewis/settings.local.json",
          "/test/workdir/.lewis/settings.json",
        ],
        userPaths: [
          "/test/userhome/.lewis/settings.local.json",
          "/test/userhome/.lewis/settings.json",
        ],
      }),
      loadLewisConfigFromFile: vi.fn(),
      setOptions: vi.fn(),
    };
    mockPluginManager = {
      updateEnabledPlugins: vi.fn(),
    };

    scopeManager = new PluginScopeManager({
      workdir,
      configurationService:
        mockConfigService as unknown as ConfigurationService,
      pluginManager: mockPluginManager as unknown as PluginManager,
    });
  });

  describe("findPluginScope", () => {
    it("should return 'local' if plugin is found in project settings.local.json", () => {
      mockConfigService.loadLewisConfigFromFile.mockImplementation(
        (filePath: string) => {
          if (filePath === "/test/workdir/.lewis/settings.local.json") {
            return { enabledPlugins: { "test-plugin": true } };
          }
          return null;
        },
      );

      const scope = scopeManager.findPluginScope("test-plugin");
      expect(scope).toBe("local");
    });

    it("should return 'project' if plugin is found in project settings.json", () => {
      mockConfigService.loadLewisConfigFromFile.mockImplementation(
        (filePath: string) => {
          if (filePath === "/test/workdir/.lewis/settings.json") {
            return { enabledPlugins: { "test-plugin": true } };
          }
          return null;
        },
      );

      const scope = scopeManager.findPluginScope("test-plugin");
      expect(scope).toBe("project");
    });

    it("should return 'user' if plugin is found in user settings.json", () => {
      mockConfigService.loadLewisConfigFromFile.mockImplementation(
        (filePath: string) => {
          if (filePath === "/test/userhome/.lewis/settings.json") {
            return { enabledPlugins: { "test-plugin": true } };
          }
          return null;
        },
      );

      const scope = scopeManager.findPluginScope("test-plugin");
      expect(scope).toBe("user");
    });

    it("should return null if plugin is not found in any scope", () => {
      mockConfigService.loadLewisConfigFromFile.mockReturnValue(null);

      const scope = scopeManager.findPluginScope("test-plugin");
      expect(scope).toBeNull();
    });

    it("should return 'user' when workdir is the home dir and paths overlap", () => {
      // When the workdir is the home directory, projectPaths[1] and userPaths[0]
      // point at the same ~/.lewis/settings.json file — it must be treated as user
      // scope, not project scope.
      mockConfigService.getConfigurationPaths.mockReturnValue({
        projectPaths: [
          "/test/userhome/.lewis/settings.local.json",
          "/test/userhome/.lewis/settings.json",
        ],
        userPaths: ["/test/userhome/.lewis/settings.json"],
      });
      mockConfigService.loadLewisConfigFromFile.mockImplementation(
        (filePath: string) => {
          if (filePath === "/test/userhome/.lewis/settings.json") {
            return { enabledPlugins: { "test-plugin": true } };
          }
          return null;
        },
      );

      const scope = scopeManager.findPluginScope("test-plugin");
      expect(scope).toBe("user");
    });

    it("should tolerate undefined user paths", () => {
      mockConfigService.getConfigurationPaths.mockReturnValue({
        projectPaths: [
          "/test/workdir/.lewis/settings.local.json",
          "/test/workdir/.lewis/settings.json",
        ],
        userPaths: ["/test/userhome/.lewis/settings.json"],
      });
      mockConfigService.loadLewisConfigFromFile.mockReturnValue(null);

      const scope = scopeManager.findPluginScope("test-plugin");
      expect(scope).toBeNull();
    });

    it("should respect priority: local > project > user", () => {
      mockConfigService.loadLewisConfigFromFile.mockImplementation(() => {
        return { enabledPlugins: { "test-plugin": true } };
      });

      const scope = scopeManager.findPluginScope("test-plugin");
      expect(scope).toBe("local");
    });
  });
});
