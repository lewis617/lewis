/**
 * Permission rules are dispatched on the shell tool name, and Bash is the only
 * shell tool left. These cases pin the remaining dispatch contract and what
 * happens to a stale `PowerShell(...)` rule left in an older settings file:
 * stored verbatim, never matched against a Bash call, no crash.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PermissionManager } from "@core/managers/permissionManager.js";
import { Container } from "@core/utils/container.js";
import type { ConfigurationService } from "@core/services/configurationService.js";
import { BASH_TOOL_NAME } from "@core/constants/tools.js";

vi.mock("@core/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const WORKDIR = "/fake/project";

function createManager(): {
  manager: PermissionManager;
  configurationService: { addAllowedRule: ReturnType<typeof vi.fn> };
} {
  const container = new Container();
  container.register("CurrentWorkdir", WORKDIR);
  const configurationService = {
    addAllowedRule: vi.fn().mockResolvedValue(undefined),
  } as unknown as ConfigurationService;
  container.register("ConfigurationService", configurationService);
  return {
    manager: new PermissionManager(container),
    configurationService: configurationService as unknown as {
      addAllowedRule: ReturnType<typeof vi.fn>;
    },
  };
}

describe("PermissionManager - shell dispatch", () => {
  let manager: PermissionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = createManager().manager;
  });

  describe("a Bash context keeps the existing behaviour", () => {
    it("auto-allows a read-only command", async () => {
      const context = manager.createContext(
        BASH_TOOL_NAME,
        "default",
        undefined,
        { command: "ls", workdir: WORKDIR },
      );

      expect(await manager.checkPermission(context)).toEqual({
        behavior: "allow",
      });
    });

    it("suggests a prefix for a single command", () => {
      const context = manager.createContext(
        BASH_TOOL_NAME,
        "default",
        undefined,
        { command: "npm test", workdir: WORKDIR },
      );

      expect(context.suggestedPrefix).toBe("npm test");
    });

    it("hides persistence for a destructive command", () => {
      const context = manager.createContext(
        BASH_TOOL_NAME,
        "default",
        undefined,
        { command: "rm -rf /", workdir: WORKDIR },
      );

      expect(context.hidePersistentOption).toBe(true);
    });
  });

  describe("persisted rules", () => {
    it("expands a Bash rule with bash syntax", async () => {
      const { manager: fresh, configurationService } = createManager();

      await fresh.addPermissionRule("Bash(npm test)");

      expect(configurationService.addAllowedRule).toHaveBeenCalledWith(
        WORKDIR,
        "Bash(npm test*)",
      );
    });

    it("stores a stale PowerShell rule verbatim and never matches it against Bash", async () => {
      const { manager: fresh, configurationService } = createManager();

      await fresh.addPermissionRule("PowerShell(npm test)");
      expect(configurationService.addAllowedRule).toHaveBeenCalledWith(
        WORKDIR,
        "PowerShell(npm test)",
      );

      fresh.updateAllowedRules(["PowerShell(npm test*)"]);
      const context = fresh.createContext(
        BASH_TOOL_NAME,
        "default",
        undefined,
        { command: "npm test", workdir: WORKDIR },
      );
      const result = await fresh.checkPermission(context);
      expect(result.behavior).toBe("deny");
    });

    it("does not treat a non-shell rule that looks similar as a shell rule", async () => {
      const { manager: fresh, configurationService } = createManager();

      await fresh.addPermissionRule("Bashrc(npm test)");

      expect(configurationService.addAllowedRule).toHaveBeenCalledWith(
        WORKDIR,
        "Bashrc(npm test)",
      );
    });
  });
});
