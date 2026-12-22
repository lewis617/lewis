import { describe, it, expect, vi, beforeEach } from "vitest";
import { Container } from "@core/utils/container.js";
import { AIManager } from "@core/managers/aiManager.js";
import type { MessageManager } from "@core/managers/messageManager.js";
import type { ToolManager } from "@core/managers/toolManager.js";
import type { GatewayConfig, ModelConfig } from "@core/types/index.js";
import type { Message } from "@core/types/messaging.js";
import { createAttachmentBlock, isAttachmentBlock } from "@core/utils/attachmentBlocks.js";
import type { WorktreeSession } from "@core/utils/worktreeSession.js";
import { isGitRepository } from "@core/utils/gitUtils.js";
import { resolveShellKind } from "@core/utils/shell/shellToolGate.js";
import { getPowerShellEdition } from "@core/utils/shell/powershellDetection.js";
import * as aiService from "@core/services/aiService.js";

/**
 * 环境事实按会话下发（isMeta 用户消息），不进 system prompt。
 *
 * 判据与技能清单 / 子代理清单 / MCP 说明完全一致（`aiManager.mcpInstructions.test.ts`
 * 等同构先例），这里只钉环境自己的行为：首发全量、稳态不重发、任一来源变化发增量、
 * 历史丢失后退化重发全量、子代理同样走 isMeta、以及各 fork 请求与主循环共用同一份前缀。
 */

vi.mock("@core/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
}));

vi.mock("@core/utils/gitUtils.js", () => ({
  isGitRepository: vi.fn(),
}));

vi.mock("@core/utils/shell/shellToolGate.js", () => ({
  collectShellToolGateInput: vi.fn(),
  resolveShellKind: vi.fn(),
}));

vi.mock("@core/utils/shell/powershellDetection.js", () => ({
  getPowerShellEdition: vi.fn(),
}));

vi.mock("@core/utils/messageOperations.js", () => ({}));

vi.mock("@core/services/memory.js", () => ({
  MemoryService: vi.fn().mockImplementation(() => ({
    getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
    getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
    ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
    getAutoMemoryContent: vi.fn().mockResolvedValue(""),
  })),
  getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
}));

vi.mock("@core/services/aiService.js", () => ({
  callAgent: vi.fn(),
  compactMessages: vi.fn(),
  transformMessagesForExplicitCache: vi.fn((m) => m),
  extendUsageWithCacheMetrics: vi.fn((u) => u),
}));

const MODEL_CONFIG: ModelConfig = {
  model: "test-agent-model",
  fastModel: "test-fast-model",
} as ModelConfig;

interface CallOptions {
  messages: Array<{ role: string; content: unknown }>;
  systemPrompt: unknown;
}

/**
 * The environment as the test flips it between turns: git state, shell kind,
 * extra directories. Read fresh by every turn through the mocks below.
 */
const envState: {
  git: "Yes" | "No";
  gitByWorkdir: ((workdir: string) => "Yes" | "No") | null;
  shell: "bash" | "powershell";
  additionalDirs: string[];
} = {
  git: "No",
  gitByWorkdir: null,
  shell: "bash",
  additionalDirs: [],
};

const worktreeSessionActive: WorktreeSession = {
  originalCwd: "/test/workdir",
  worktreePath: "/test/workdir/.lewis/worktrees/test-feature",
  worktreeBranch: "lewis-test-feature",
  worktreeName: "test-feature",
  isNew: true,
  repoRoot: "/test/workdir",
};

function createHarness(
  options: {
    modelConfig?: ModelConfig;
    subagentType?: string;
    workdir?: string;
  } = {},
) {
  const workdir = options.workdir ?? "/test/workdir";
  const container = new Container();
  const messages: Message[] = [];

  const mockMessageManager = {
    getSessionId: vi.fn().mockReturnValue("test-session-id"),
    getMessages: vi.fn(() => [...messages]),
    addAssistantMessage: vi.fn(),
    addUserMessage: vi.fn((params: { content: string; isMeta?: boolean }) => {
      messages.push({
        id: `m${messages.length}`,
        role: "user",
        timestamp: "2026-09-15T00:00:00.000Z",
        isMeta: params.isMeta,
        blocks: [{ type: "text", content: params.content }],
      });
      return `m${messages.length}`;
    }),
    addAttachmentMessage: vi.fn(
      (kind: string, payload: unknown, rendered: string) => {
        const id = `m${messages.length}`;
        messages.push({
          id,
          role: "user",
          timestamp: "2026-09-15T00:00:00.000Z",
          isMeta: true,
          blocks: [createAttachmentBlock(kind, payload, rendered)],
        });
        return id;
      },
    ),
    addAttachmentMessageIfAbsent: vi.fn(() => false),
    appendCurrentMessageContent: vi.fn(),
    updateToolBlock: vi.fn(),
    mergeAssistantAdditionalFields: vi.fn(),
    setMessages: vi.fn(),
    getLatestTotalTokens: vi.fn().mockReturnValue(0),
    getCombinedMemory: vi.fn().mockResolvedValue(""),
    getMemoryForInjection: vi.fn().mockResolvedValue({ prependContent: "" }),
    processTriggeredRules: vi.fn().mockReturnValue([]),
    addNoticeBlock: vi.fn(),
    setlatestTotalTokens: vi.fn(),
    saveSession: vi.fn().mockResolvedValue(undefined),
    compactMessagesAndUpdateSession: vi.fn(),
    getTranscriptPath: vi.fn().mockReturnValue("/test/transcript.md"),
    triggerFileRead: vi.fn(),
    finalizeStreamingBlocks: vi.fn(),
    finalizeAbortedToolBlocks: vi.fn(),
  } as unknown as MessageManager;

  const mockToolManager = {
    getToolsConfig: vi.fn().mockReturnValue([]),
    getTools: vi.fn().mockReturnValue([]),
    list: vi.fn().mockReturnValue([]),
    execute: vi.fn(),
    isConcurrencySafe: vi.fn().mockReturnValue(true),
  } as unknown as ToolManager;

  container.register("ConfigurationService", {
    setOptions: vi.fn(),
    resolveGatewayConfig: vi.fn().mockReturnValue({
      apiKey: "test-api-key",
      baseURL: "https://test-gateway.com",
    } as GatewayConfig),
    resolveModelConfig: vi.fn().mockReturnValue(options.modelConfig ?? MODEL_CONFIG),
    resolveContextWindow: vi.fn().mockReturnValue(96000),
    resolveMaxOutputTokens: vi.fn().mockReturnValue(4096),
    resolveAutoMemoryEnabled: vi.fn().mockReturnValue(false),
    resolveLanguage: vi.fn().mockReturnValue(undefined),
    getEnvironmentVars: vi.fn().mockReturnValue({}),
  });
  container.register("MessageManager", mockMessageManager);
  container.register("ToolManager", mockToolManager);
  container.register("TaskManager", {
    on: vi.fn(),
    listTasks: vi.fn().mockResolvedValue([]),
  });
  container.register("MemoryService", {
    getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
    getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
    ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
    getAutoMemoryContent: vi.fn().mockResolvedValue(""),
  });
  container.register("PermissionManager", {
    getCurrentEffectiveMode: vi.fn().mockReturnValue("default"),
    isToolDenied: vi.fn().mockReturnValue(false),
    clearTemporaryRules: vi.fn(),
    getPlanFilePath: vi.fn().mockReturnValue(undefined),
    setHasExitedPlanMode: vi.fn(),
    hasExitedPlanModeInSession: vi.fn(() => false),
    setNeedsPlanModeExitAttachment: vi.fn(),
    getNeedsPlanModeExitAttachment: vi.fn(() => false),
    getEffectiveAdditionalDirectories: vi.fn(() => [
      ...envState.additionalDirs,
    ]),
  });
  container.register("SubagentManager", {
    getConfigurations: vi.fn().mockReturnValue([]),
  });
  container.register("SkillManager", {
    getAvailableSkills: vi.fn().mockReturnValue([]),
  });
  container.register("MessageQueue", {
    hasNotifications: vi.fn().mockReturnValue(false),
    drainNotifications: vi.fn().mockReturnValue([]),
  });
  container.register("CurrentWorkdir", workdir);

  const aiManager = new AIManager(container, {
    workdir,
    stream: false,
    ...(options.subagentType ? { subagentType: options.subagentType } : {}),
  });

  return { aiManager, messages, container };
}

function callAgentReturningText() {
  vi.mocked(aiService.callAgent).mockImplementation(async () => ({
    content: "Test response",
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    tool_calls: [],
  }));
}

function envAnnouncements(messages: Message[]): Message[] {
  return messages.filter((message) =>
    message.blocks.some((block) => isAttachmentBlock(block, "environment")),
  );
}

function textOf(message: Message): string {
  return message.blocks
    .map((block) => {
      if (block.type === "text") return block.content;
      if (block.type === "attachment") return block.rendered;
      return "";
    })
    .join("");
}

function lastCallOptions(): CallOptions {
  const calls = vi.mocked(aiService.callAgent).mock.calls;
  return calls[calls.length - 1][0] as unknown as CallOptions;
}

function mainCallOptions(): CallOptions {
  const calls = vi.mocked(aiService.callAgent).mock.calls;
  return calls[0][0] as unknown as CallOptions;
}

describe("AIManager environment context announcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    callAgentReturningText();
    envState.git = "No";
    envState.gitByWorkdir = null;
    envState.shell = "bash";
    envState.additionalDirs = [];
    process.env.SHELL = "/bin/bash";

    vi.mocked(isGitRepository).mockImplementation((workdir: string) =>
      envState.gitByWorkdir ? envState.gitByWorkdir(workdir) : envState.git,
    );
    vi.mocked(resolveShellKind).mockImplementation(
      () => envState.shell as unknown as ReturnType<typeof resolveShellKind>,
    );
    vi.mocked(getPowerShellEdition).mockReturnValue("core");
  });

  it("announces the environment as an isMeta user message in the first request, and keeps it out of the system prompt", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });

    const [snapshot] = envAnnouncements(messages);
    expect(snapshot?.isMeta).toBe(true);
    expect(
      snapshot?.blocks.some((block) => isAttachmentBlock(block, "environment")),
    ).toBe(true);
    const text = textOf(snapshot);
    // Wrapped like every other injected reminder in this repo.
    expect(text.startsWith("<system-reminder>\n# Environment")).toBe(true);
    expect(text.endsWith("</system-reminder>")).toBe(true);
    expect(text).toContain("# Environment");
    expect(text).toContain("Primary working directory: /test/workdir");
    expect(text).toContain("Is a git repository: No");
    expect(text).toContain("OS Version:");

    // Same request carries the snapshot...
    expect(JSON.stringify(lastCallOptions().messages)).toContain(
      "Primary working directory: /test/workdir",
    );
    // ...and the system prompt never does: an environment change must not
    // rewrite the cached prefix.
    expect(JSON.stringify(lastCallOptions().systemPrompt)).not.toContain(
      "# Environment",
    );
    expect(JSON.stringify(lastCallOptions().systemPrompt)).not.toContain(
      "Primary working directory",
    );
  });

  it("announces once, not once per turn, while the environment is unchanged", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    await aiManager.sendAIMessage({ recursionDepth: 0 });
    await aiManager.sendAIMessage({ recursionDepth: 0 });

    expect(envAnnouncements(messages)).toHaveLength(1);
  });

  it("appends an incremental update when the git state changes, leaving earlier history untouched", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    const before = messages.map((message) => JSON.stringify(message));

    envState.git = "Yes";
    await aiManager.sendAIMessage({ recursionDepth: 0 });

    const all = envAnnouncements(messages);
    expect(all).toHaveLength(2);
    const next = textOf(all[1]);
    expect(next).toContain("# Environment update");
    expect(next).toContain("Is a git repository: Yes (was No)");
    // Only the field that moved — no full block repeated.
    expect(next).not.toContain("Primary working directory");
    expect(next).not.toContain("\n# Environment\n");
    // Append-only: the bytes already sent are unchanged.
    expect(
      messages.slice(0, before.length).map((message) => JSON.stringify(message)),
    ).toEqual(before);
  });

  it("appends an incremental update when additional working directories change", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    envState.additionalDirs = ["/opt/shared"];
    await aiManager.sendAIMessage({ recursionDepth: 0 });

    const all = envAnnouncements(messages);
    expect(all).toHaveLength(2);
    expect(textOf(all[1])).toContain("# Environment update");
    expect(textOf(all[1])).toContain("Additional working directories added:");
    expect(textOf(all[1])).toContain("  - /opt/shared");
  });

  it("appends an incremental update when the shell switches", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    envState.shell = "powershell";
    await aiManager.sendAIMessage({ recursionDepth: 0 });

    const all = envAnnouncements(messages);
    expect(all).toHaveLength(2);
    expect(textOf(all[1])).toContain("# Environment update");
    expect(textOf(all[1])).toContain("Shell: PowerShell 7");
    // The previous shell's value is the whole description: on Windows a bash
    // line carries a platform suffix ("bash (use Unix shell syntax…)"), so
    // match the prefix instead of a bare "(was bash)".
    expect(textOf(all[1])).toContain("(was bash");
    expect(textOf(all[1])).not.toContain("Primary working directory");
  });

  it("appends an incremental update when a worktree session starts", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    aiManager.setWorktreeSession(worktreeSessionActive);
    await aiManager.sendAIMessage({ recursionDepth: 0 });

    const all = envAnnouncements(messages);
    expect(all).toHaveLength(2);
    expect(textOf(all[1])).toContain("# Environment update");
    expect(textOf(all[1])).toContain("This is a git worktree");
    // Primary working directory stays the session's opening directory and was
    // unchanged, so the update does not restate it.
    expect(textOf(all[1])).not.toContain("Primary working directory");
  });

  it("computes Is a git repository from the moving workdir", async () => {
    envState.gitByWorkdir = (workdir) =>
      workdir.startsWith("/test/workdir") ? "Yes" : "No";
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    expect(textOf(envAnnouncements(messages)[0])).toContain(
      "Is a git repository: Yes",
    );

    // A cd out of the repository moves the current workdir (not the primary
    // one) and must flip the fact.
    aiManager.setCurrentWorkdir("/tmp/outside");
    await aiManager.sendAIMessage({ recursionDepth: 0 });

    expect(isGitRepository).toHaveBeenCalledWith("/tmp/outside");
    const all = envAnnouncements(messages);
    expect(all).toHaveLength(2);
    expect(textOf(all[1])).toContain("# Environment update");
    expect(textOf(all[1])).toContain("Is a git repository: No (was Yes)");
  });

  it("re-announces the full snapshot when the history no longer holds one (compaction / rewind)", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    expect(envAnnouncements(messages)).toHaveLength(1);

    // Compaction / rewind folds the history down to a summary block.
    messages.length = 0;
    messages.push({
      id: "compact-1",
      role: "assistant",
      timestamp: "2026-09-15T00:00:00.000Z",
      blocks: [{ type: "compact", content: "Summary of the earlier turns" }],
    } as unknown as Message);

    await aiManager.sendAIMessage({ recursionDepth: 0 });

    const all = envAnnouncements(messages);
    expect(all).toHaveLength(1);
    expect(textOf(all[0])).toContain("# Environment");
    expect(textOf(all[0])).toContain("Primary working directory: /test/workdir");
  });

  it("injects the same snapshot and system prompt into the /btw fork prefix", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    const mainOptions = mainCallOptions();
    const [mainEnv] = envAnnouncements(messages);
    const envLine = JSON.stringify(textOf(mainEnv).split("\n")[1]).slice(1, -1);

    await aiManager.runBtwFork("why is it like this?");

    const btwOptions = lastCallOptions();
    expect(JSON.stringify(btwOptions.systemPrompt)).toBe(
      JSON.stringify(mainOptions.systemPrompt),
    );
    expect(JSON.stringify(btwOptions.messages)).toContain(envLine);
    expect(JSON.stringify(btwOptions.messages)).toContain(
      "Primary working directory: /test/workdir",
    );
  });

  it("injects the same snapshot and system prompt into the compaction fork", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    const mainOptions = mainCallOptions();
    const [mainEnv] = envAnnouncements(messages);
    const envLine = JSON.stringify(textOf(mainEnv).split("\n")[1]).slice(1, -1);
    const callCountAfterMain = vi.mocked(aiService.callAgent).mock.calls.length;

    await aiManager.compactConversation();

    const compactCalls = vi
      .mocked(aiService.callAgent)
      .mock.calls.slice(callCountAfterMain);
    expect(compactCalls.length).toBeGreaterThan(0);
    const compactOptions = compactCalls[0][0] as unknown as CallOptions;
    expect(JSON.stringify(compactOptions.systemPrompt)).toBe(
      JSON.stringify(mainOptions.systemPrompt),
    );
    expect(JSON.stringify(compactOptions.messages)).toContain(envLine);
    expect(JSON.stringify(compactOptions.messages)).toContain(
      "Primary working directory: /test/workdir",
    );
  });

  it("injects the same snapshot and system prompt into the auto-memory fork", async () => {
    const { aiManager, messages } = createHarness();

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    const mainOptions = mainCallOptions();
    const [mainEnv] = envAnnouncements(messages);
    const envLine = JSON.stringify(textOf(mainEnv).split("\n")[1]).slice(1, -1);

    await aiManager.runAutoMemoryFork(messages, "extract durable memories", {
      canUseTool: () => false,
    });

    const forkOptions = lastCallOptions();
    expect(JSON.stringify(forkOptions.systemPrompt)).toBe(
      JSON.stringify(mainOptions.systemPrompt),
    );
    expect(JSON.stringify(forkOptions.messages)).toContain(envLine);
    expect(JSON.stringify(forkOptions.messages)).toContain(
      "Primary working directory: /test/workdir",
    );
  });

  it("announces the environment for a subagent too, from the subagent's own workdir, with no env in its system prompt", async () => {
    const { aiManager, messages } = createHarness({
      subagentType: "general-purpose",
      workdir: "/sub/workdir",
    });

    await aiManager.sendAIMessage({ recursionDepth: 0 });

    const announcements = envAnnouncements(messages);
    expect(announcements).toHaveLength(1);
    expect(announcements[0].isMeta).toBe(true);
    expect(textOf(announcements[0])).toContain("# Environment");
    expect(textOf(announcements[0])).toContain(
      "Primary working directory: /sub/workdir",
    );

    // No env facts left in a subagent's system prompt; the behavioural notes
    // (not env facts) stay.
    const systemPrompt = JSON.stringify(lastCallOptions().systemPrompt);
    expect(systemPrompt).not.toContain("# Environment");
    expect(systemPrompt).not.toContain("<env>");
    expect(systemPrompt).not.toContain("Primary working directory");
    expect(systemPrompt).not.toContain("Working directory:");
    expect(systemPrompt).toContain("Agent threads always have their cwd reset");
  });

  it("does not repeat a subagent's environment on later turns", async () => {
    const { aiManager, messages } = createHarness({
      subagentType: "general-purpose",
    });

    await aiManager.sendAIMessage({ recursionDepth: 0 });
    await aiManager.sendAIMessage({ recursionDepth: 0 });

    expect(envAnnouncements(messages)).toHaveLength(1);
  });

  it("still injects the snapshot on a non-Claude protocol with prompt caching off", async () => {
    const { aiManager, messages } = createHarness({
      modelConfig: {
        model: "test-agent-model",
        fastModel: "test-fast-model",
        capabilities: { apiType: "chat", promptCaching: false },
      } as ModelConfig,
    });

    await aiManager.sendAIMessage({ recursionDepth: 0 });

    expect(envAnnouncements(messages)).toHaveLength(1);
    expect(JSON.stringify(lastCallOptions().systemPrompt)).not.toContain(
      "# Environment",
    );
    expect(JSON.stringify(lastCallOptions().messages)).toContain(
      "Primary working directory: /test/workdir",
    );
  });

  it("still injects the snapshot on the Messages protocol with prompt caching on", async () => {
    const { aiManager, messages } = createHarness({
      modelConfig: {
        model: "test-claude-model",
        fastModel: "test-claude-fast",
        capabilities: { apiType: "messages", promptCaching: true },
      } as ModelConfig,
    });

    await aiManager.sendAIMessage({ recursionDepth: 0 });

    expect(envAnnouncements(messages)).toHaveLength(1);
    expect(JSON.stringify(lastCallOptions().systemPrompt)).not.toContain(
      "# Environment",
    );
    expect(JSON.stringify(lastCallOptions().messages)).toContain(
      "Primary working directory: /test/workdir",
    );
  });
});
