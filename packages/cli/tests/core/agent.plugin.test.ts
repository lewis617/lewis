import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Agent } from "@core/agent.js";
import { PluginLoader } from "@core/services/pluginLoader.js";
import { cleanupMetaOnlySessions } from "@core/services/session.js";
import * as fs from "fs/promises";
import * as os from "os";
import { exec } from "child_process";

vi.mock("fs/promises");
vi.mock("child_process");
vi.mock("@core/services/session.js");
vi.mock("@core/managers/aiManager.js");
vi.mock("@core/managers/mcpManager.js");
vi.mock("@core/managers/skillManager.js");

import { SkillManager } from "@core/managers/skillManager.js";

describe("Agent Plugin Integration", () => {
  const workdir = "/test/workdir";
  let activeAgent: Agent | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cleanupMetaOnlySessions).mockResolvedValue(0);
    vi.mocked(fs.readFile).mockResolvedValue("");
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
    vi.mocked(os.homedir).mockReturnValue("/home/user");

    // Mock SkillManager.getAvailableSkills to return empty array
    vi.mocked(SkillManager.prototype.getAvailableSkills).mockReturnValue([]);

    // Mock exec for SlashCommandManager
    vi.mocked(exec).mockImplementation((_cmd, options, callback) => {
      const mockResult = { stdout: "mock output", stderr: "" };
      if (typeof options === "function") {
        (
          options as (
            error: Error | null,
            stdout: unknown,
            stderr: string,
          ) => void
        )(null, mockResult, "");
      } else if (callback) {
        callback(null, mockResult as unknown as string, "");
      }
      return {} as unknown as ReturnType<typeof exec>;
    });

    // Spy on PluginLoader
    vi.spyOn(PluginLoader, "loadManifest").mockImplementation(async () => ({
      name: "test-plugin",
      description: "A test plugin",
      version: "1.0.0",
    }));
  });

  afterEach(async () => {
    if (activeAgent) {
      await activeAgent.destroy();
      activeAgent = undefined;
    }
  });

  // 插件变更的就地重载：同一个会话里换装，会话 id 不变，卸载掉的能力随之消失。
  it("should swap plugin capabilities in place without touching the session", async () => {
    const mockManifest = {
      name: "test-plugin",
      description: "A test plugin",
      version: "1.0.0",
    };
    vi.spyOn(PluginLoader, "loadManifest").mockResolvedValue(mockManifest);

    const agent = await Agent.create({
      workdir,
      plugins: [{ type: "local", path: "plugins/test-plugin" }],
    });
    activeAgent = agent;
    const sessionId = agent.sessionId;
    const messagesBefore = agent.messages.length;
    expect(
      (await agent.getSlashCommands()).some(
        (c) => c.id === "test-plugin:new-skill",
      ),
    ).toBe(false);

    // 磁盘上该插件多出一个技能，重载后它的斜杠命令随之出现。
    vi.mocked(SkillManager.prototype.getAvailableSkills).mockReturnValue([
      {
        name: "test-plugin:new-skill",
        description: "A plugin skill",
        type: "plugin",
        skillPath: "/test/workdir/plugins/test-plugin/skills/new-skill",
        pluginName: "test-plugin",
      },
    ] as unknown as ReturnType<
      typeof SkillManager.prototype.getAvailableSkills
    >);

    const result = await agent.reloadPlugins();

    expect(result.failures).toEqual([]);
    expect(result.plugins).toContain("test-plugin");
    // 就地：会话未重建、消息未清空。
    expect(agent.sessionId).toBe(sessionId);
    expect(agent.messages.length).toBe(messagesBefore);
    const commands = await agent.getSlashCommands();
    // 插件技能带来的斜杠命令在重载时重新派生。
    expect(commands.some((c) => c.id === "test-plugin:new-skill")).toBe(true);
  });
});
