import React from "react";
import {
  cleanup,
  render as originalRender,
  type WindowSize,
} from "../helpers/inkHarness.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import { BackgroundTaskManager } from "../../src/components/BackgroundTaskManager.js";
import { ChatProvider } from "../../src/contexts/useChat.js";
import { AppProvider } from "../../src/contexts/useAppConfig.js";
import {
  Agent,
  stripAnsiColors,
  type BackgroundTask,
  type WorkflowRun,
} from "@core/index.js";

const unmounts: Array<() => void> = [];
const render = (tree: React.ReactElement, size: WindowSize = {}) => {
  const result = originalRender(tree, size);
  unmounts.push(result.unmount);
  return result;
};

vi.mock("../../src/contexts/useAppConfig.js", async () => {
  const actual = await vi.importActual("../../src/contexts/useAppConfig.js");
  return {
    ...actual,
    useAppConfig: vi.fn(() => ({
      restoreSessionId: undefined,
      continueLastSession: false,
    })),
  };
});

vi.mock("@core/index.js", async () => {
  const actual = await vi.importActual("@core/index.js");
  return { ...actual, Agent: { create: vi.fn() } };
});

/**
 * 详情面板的高度不变量：一帧渲染出来的行数不能超过终端行数。Ink 在一帧比终端高
 * 时会退化成整屏清屏重绘，/tasks 的长日志就是因此"翻起来很奇怪"。
 */
const frameRows = (frame: string): number =>
  stripAnsiColors(frame).split("\n").length;

const shellTask = (id: string, extra: Partial<BackgroundTask> = {}) =>
  ({
    id,
    type: "shell",
    command: "npm test",
    description: "npm test",
    status: "completed" as const,
    startTime: Date.now(),
    ...extra,
  }) as unknown as BackgroundTask;

const workflowTask = (id: string) =>
  ({
    id,
    type: "workflow",
    description: "Workflow: audit-and-fix",
    status: "running" as const,
    startTime: Date.now(),
  }) as unknown as BackgroundTask;

const makeAgent = (overrides: Record<string, unknown> = {}) => ({
  sessionId: "test-session",
  messages: [],
  backgroundTasks: [],
  getBackgroundTaskOutput: vi.fn(() => ({
    stdout: "",
    stderr: "",
    status: "completed",
  })),
  stopBackgroundTask: vi.fn(),
  getPermissionMode: vi.fn(() => "default"),
  getMcpServers: vi.fn(() => []),
  getSlashCommands: vi.fn(() => []),
  getHooksByScope: vi.fn(async () => ({})),
  destroy: vi.fn(),
  isLoading: false,
  latestTotalTokens: 0,
  isCommandRunning: false,
  isCompacting: false,
  userInputHistory: [],
  getModelConfig: vi.fn(() => ({
    model: "test-model",
    fastModel: "test-fast-model",
  })),
  getConfiguredModels: vi.fn(() => []),
  getGatewayConfig: vi.fn(() => ({ serverUrl: "http://localhost:8080" })),
  getContextWindow: vi.fn(() => 128000),
  getWorkflowRuns: vi.fn(async () => []),
  getWorkflowAgentActivity: vi.fn(() => ""),
  ...overrides,
});

/** Mount the panel at `rows`, feed it one task, open its detail view. */
const openDetail = async (options: {
  rows: number;
  task: BackgroundTask;
  output?: { stdout: string; stderr: string; status: string };
  runs?: WorkflowRun[];
  activity?: string;
}) => {
  const agent = makeAgent({
    getWorkflowRuns: vi.fn(async () => options.runs ?? []),
    getWorkflowAgentActivity: vi.fn(() => ({
      activity: options.activity ?? "",
    })),
  });
  if (options.output) {
    agent.getBackgroundTaskOutput = vi.fn(() => ({
      ...options.output!,
      status: (options.output!.status ?? "completed") as string,
    })) as unknown as typeof agent.getBackgroundTaskOutput;
  }
  vi.mocked(Agent.create).mockResolvedValue(agent as unknown as Agent);

  const result = render(
    <AppProvider>
      <ChatProvider>
        <BackgroundTaskManager onCancel={vi.fn()} />
      </ChatProvider>
    </AppProvider>,
    { rows: options.rows },
  );

  await vi.waitFor(() => {
    expect(Agent.create).toHaveBeenCalled();
  });
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0].callbacks!;
  callbacks.onBackgroundTasksChange!([options.task]);

  await vi.waitFor(() => {
    expect(result.lastFrame() ?? "").toContain(options.task.id);
  });
  result.stdin.write("\r");
  await vi.waitFor(() => {
    expect(result.lastFrame() ?? "").toContain("Background Task Details");
  });
  await result.settle();
  return result;
};

describe("task detail viewport caps (P0)", () => {
  afterEach(() => {
    for (const unmount of unmounts.splice(0)) unmount();
    cleanup();
  });

  describe("shell detail", () => {
    const outputOf = (stdout: string, stderr = "") => ({
      stdout,
      stderr,
      status: "completed",
    });

    it("keeps a full stdout and a non-empty stderr inside a 24-row terminal", async () => {
      const rows = 24;
      const stdout = Array.from({ length: 10 }, (_, i) => `line ${i}`).join(
        "\n",
      );
      const { lastFrame } = await openDetail({
        rows,
        task: shellTask("task-1"),
        output: outputOf(stdout, "boom"),
      });
      const frame = lastFrame() ?? "";

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      expect(frame).toContain("OUTPUT (last 10 lines):");
      expect(frame).toContain("ERRORS:");
      // Tail only: the newest line is there, the oldest is not, and the block
      // says how many of the lines it kept.
      expect(frame).toContain("line 9");
      expect(frame).not.toContain("line 0");
      expect(frame).toMatch(/Showing \d+ lines? of/);
    });

    it("shows the whole 10-line tail when the terminal has room for it", async () => {
      const rows = 40;
      const stdout = Array.from({ length: 10 }, (_, i) => `line ${i}`).join(
        "\n",
      );
      const { lastFrame } = await openDetail({
        rows,
        task: shellTask("task-1"),
        output: outputOf(stdout),
      });
      const frame = lastFrame() ?? "";

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      expect(frame).toContain("line 0");
      expect(frame).toContain("line 9");
      // Nothing was dropped, so the notice carries no "of <size>" tail.
      expect(frame).toContain("Showing 10 lines");
      expect(frame).not.toContain("Showing 10 lines of");
    });

    it("reduces thousands of log lines to the last 10", async () => {
      const rows = 40;
      const stdout = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join(
        "\n",
      );
      const { lastFrame } = await openDetail({
        rows,
        task: shellTask("task-1"),
        output: outputOf(stdout),
      });
      const frame = lastFrame() ?? "";

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      expect(frame).toContain("line 4999");
      expect(frame).not.toContain("line 0");
      expect(frame).toMatch(/Showing 10 lines of \d/);
      // The whole buffer never reaches the frame.
      expect(frame.length).toBeLessThan(4000);
    });

    it("bounds one 200 KB line by bytes and display width", async () => {
      const rows = 24;
      const stdout = `head ${"x".repeat(200_000)} TAIL-MARKER`;
      const { lastFrame } = await openDetail({
        rows,
        task: shellTask("task-1"),
        output: outputOf(stdout),
      });
      const frame = lastFrame() ?? "";

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      // The tail is what survives, cut from the left behind an ellipsis rather
      // than wrapped over hundreds of rows.
      expect(frame).toContain("TAIL-MARKER");
      expect(frame).toContain("…");
      expect(frame).toMatch(/Showing 1 line of \d/);
      expect(frame.length).toBeLessThan(4000);
      expect(stripAnsiColors(frame)).not.toContain("x".repeat(200));
    });

    it("shows only what the last \\r of a progress line left on screen", async () => {
      const rows = 24;
      const stdout = "progress 0%\rprogress 50%\rprogress 100%";
      const { lastFrame } = await openDetail({
        rows,
        task: shellTask("task-1"),
        output: outputOf(stdout),
      });
      const frame = lastFrame() ?? "";

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      expect(frame).toContain("progress 100%");
      expect(frame).not.toContain("progress 0%");
      expect(frame).not.toContain("progress 50%");
    });

    it("strips ANSI colour instead of rendering or measuring it", async () => {
      const rows = 24;
      const stdout = Array.from(
        { length: 40 },
        (_, i) => `\u001b[31mline ${i}\u001b[0m`,
      ).join("\n");
      const { lastFrame } = await openDetail({
        rows,
        task: shellTask("task-1"),
        output: outputOf(stdout),
      });
      const frame = lastFrame() ?? "";
      const plain = stripAnsiColors(frame);

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      expect(plain).not.toContain("[31m");
      expect(plain).not.toContain("[0m");
      // Last line is visibly intact — the escapes are gone, not counted as
      // printable width and pushed into the ellipsis.
      expect(plain).toContain("line 39");
    });

    it("stays inside a terminal only 10 rows tall", async () => {
      const rows = 10;
      const stdout = Array.from({ length: 200 }, (_, i) => `line ${i}`).join(
        "\n",
      );
      const { lastFrame } = await openDetail({
        rows,
        task: shellTask("task-1"),
        output: outputOf(stdout, "boom"),
      });
      const frame = lastFrame() ?? "";

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
    });
  });

  describe("workflow run detail", () => {
    const bigRun = (overrides: Partial<WorkflowRun> = {}): WorkflowRun =>
      ({
        runId: "wf_1",
        meta: { name: "audit-and-fix", description: "Audit then fix" },
        status: "running",
        scriptPath: "/tmp/workflows/run/script.ts",
        startTime: Date.now() - 3000,
        totalAgents: 20,
        totalTokens: 90_000,
        phases: Array.from({ length: 12 }, (_, i) => ({
          title: `Phase-${i}`,
          agentCount: 1,
          tokens: 100,
          elapsed: 100,
          startTime: Date.now(),
        })),
        agents: Array.from({ length: 20 }, (_, i) => ({
          index: i,
          label: `worker-${i}`,
          agentType: "general-purpose",
          status: "completed",
          tokens: 100,
          toolUses: 1,
        })),
        failures: Array.from({ length: 5 }, (_, i) => `Failure-${i}`),
        logs: Array.from({ length: 50 }, (_, i) => `log-${i}`),
        ...overrides,
      }) as unknown as WorkflowRun;

    it("windows phases, failures and agents and counts what it hid", async () => {
      const rows = 40;
      const { lastFrame } = await openDetail({
        rows,
        task: workflowTask("wf_1"),
        runs: [bigRun()],
      });
      const frame = lastFrame() ?? "";

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      // Unbounded lists are windowed with a count, not dumped.
      expect(frame).toMatch(/… \+\d+ more (failures|phases)/);
      expect(frame).not.toContain("Phase-11");
      expect(frame).not.toContain("worker-19");
      // The log block is a capped tail — the last entries, never the first.
      expect(frame).toMatch(/Showing \d+ lines? of/);
      expect(frame).toContain("log-49");
      expect(frame).not.toContain("log-0");
      expect(frame.length).toBeLessThan(6000);
    });

    it("keeps the highlighted agent visible inside the window", async () => {
      const rows = 60;
      const { lastFrame, stdin, settle } = await openDetail({
        rows,
        task: workflowTask("wf_1"),
        runs: [bigRun({ failures: [], phases: [], logs: [] })],
      });

      // Selection starts at the first agent; the list shows a window of five
      // and says how many are below it.
      expect(lastFrame() ?? "").toContain("worker-0");
      expect(lastFrame() ?? "").toMatch(/↓ \d+ more/);

      for (let i = 0; i < 10; i++) {
        stdin.write("\u001B[B");
      }
      await settle();

      const frame = lastFrame() ?? "";
      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      // The cursor moved to agent 11 and the window followed it.
      expect(frame).toContain("▶ 11. worker-10");
      expect(frame).toMatch(/↑ \d+ more/);
      expect(frame).toMatch(/↓ \d+ more/);
      expect(frame).not.toContain("worker-0 ");
    });

    it("fits a run with many phases, agents and failures into a 24-row terminal", async () => {
      const rows = 24;
      const { lastFrame } = await openDetail({
        rows,
        task: workflowTask("wf_1"),
        runs: [bigRun()],
      });
      const frame = lastFrame() ?? "";

      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      expect(frame).toContain("Script: /tmp/workflows/run/script.ts");
    });

    it("caps the agent card's activity log like the shell output block", async () => {
      const rows = 24;
      const activity = `${Array.from(
        { length: 2000 },
        (_, i) => `activity-${i}`,
      ).join("\n")}\n${"y".repeat(50_000)} ACTIVITY-TAIL`;
      const { lastFrame, stdin, settle } = await openDetail({
        rows,
        task: workflowTask("wf_1"),
        runs: [
          bigRun({
            failures: [],
            phases: [],
            agents: [
              {
                index: 0,
                label: "scout",
                status: "running",
                promptPreview: "scan the repo",
              },
            ],
            logs: [],
          }),
        ],
        activity,
      });

      stdin.write("\r");
      await vi.waitFor(() => {
        expect(lastFrame() ?? "").toContain("Activity (last 10 lines):");
      });
      await settle();

      const frame = lastFrame() ?? "";
      expect(frameRows(frame)).toBeLessThanOrEqual(rows);
      expect(frame).toContain("Agent #1");
      expect(frame).toContain("Showing");
      expect(frame).toContain("ACTIVITY-TAIL");
      expect(frame).not.toContain("activity-0");
      expect(frame.length).toBeLessThan(6000);
    });
  });
});
