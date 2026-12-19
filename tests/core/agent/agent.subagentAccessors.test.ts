/**
 * Agent subagent accessor tests.
 *
 * Covers the read-only accessors added for the CLI /agents overlay:
 * getSubagentConfigurations() and getActiveSubagentInstances().
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Agent } from "@core/agent.js";
import { loadMergedLewisConfig } from "@core/services/configurationService.js";
import {
  getUserConfigPaths,
  getProjectConfigPaths,
} from "@core/utils/configPaths.js";

// Mock configPaths to return empty arrays so we don't load actual settings.json
vi.mock("@core/utils/configPaths.js", async () => {
  const actual = await vi.importActual("@core/utils/configPaths.js");
  return {
    ...actual,
    getUserConfigPaths: vi.fn(),
    getProjectConfigPaths: vi.fn(),
  };
});

// Mock loadMergedLewisConfig
vi.mock("@core/services/configurationService.js", async () => {
  const actual = await vi.importActual(
    "@core/services/configurationService.js",
  );
  return {
    ...actual,
    loadMergedLewisConfig: vi.fn(),
  };
});

describe("Agent subagent accessors", () => {
  let agent: Agent;
  const mockWorkdir = "/mock/workdir";

  beforeEach(async () => {
    // Clear environment variables that might interfere
    delete process.env.LEWIS_API_KEY;
    delete process.env.LEWIS_BASE_URL;
    delete process.env.LEWIS_MODEL;
    delete process.env.LEWIS_FAST_MODEL;
    delete process.env.LEWIS_CONTEXT_WINDOW;
    // Reset and setup loadMergedLewisConfig mock
    vi.mocked(loadMergedLewisConfig).mockReturnValue(null);
    // Point the config loader at paths that cannot exist: no real
    // settings.json is read, and the arrays keep their real length (an empty
    // array would make loadMergedLewisConfig call existsSync(undefined)).
    vi.mocked(getUserConfigPaths).mockReturnValue([
      "/mock/home/.lewis/settings.json",
    ]);
    vi.mocked(getProjectConfigPaths).mockReturnValue([
      `${mockWorkdir}/.lewis/settings.local.json`,
      `${mockWorkdir}/.lewis/settings.json`,
    ]);

    process.env.LEWIS_API_KEY = "test-token";
    process.env.LEWIS_BASE_URL = "https://test.url";
    process.env.LEWIS_MODEL = "test-model";

    agent = await Agent.create({
      workdir: mockWorkdir,
    });
  });

  afterEach(async () => {
    if (agent) {
      await agent.destroy();
    }
    vi.clearAllMocks();
  });

  it("should return loaded subagent configurations", () => {
    const configs = agent.getSubagentConfigurations();

    // Built-in agents are always present in a fresh session
    expect(Array.isArray(configs)).toBe(true);
    expect(configs.length).toBeGreaterThan(0);
    expect(configs[0]).toMatchObject({
      name: expect.any(String),
      description: expect.any(String),
      systemPrompt: expect.any(String),
    });
  });

  it("should return no active subagent instances in a fresh session", () => {
    const instances = agent.getActiveSubagentInstances();

    expect(Array.isArray(instances)).toBe(true);
    expect(instances).toHaveLength(0);
  });
});
