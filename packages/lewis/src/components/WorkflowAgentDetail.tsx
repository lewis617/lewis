/**
 * WorkflowAgentDetail — one workflow agent's own card, rendered for the terminal.
 *
 * Information model: title, `Prompt`, `Activity`, `Outcome`. The carrier is Ink
 * text lines. A panel has no pager, so Activity is a fixed-height tail viewport
 * like the panel's OUTPUT block: the last 8 KiB / last 10 lines, one row per
 * line, with "Showing N lines of X" — an agent log that is one long line or
 * thousands of lines cannot grow the card past the terminal.
 *
 * Activity is the tail of `agents/<index>.log`, read in-process (CLI embeds the
 * Agent) on the same 1.5 s cadence the run itself is rendered at, and only
 * while the agent still runs.
 */

import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { displayWidthOf, type WorkflowAgentState } from "../core/index.js";
import { useChat } from "../contexts/useChat.js";
import { useTerminalSize } from "../contexts/useTerminalSize.js";
import { LOG_BLOCK_CHROME_ROWS, TaskLogViewport } from "./TaskLogViewport.js";
import { agentStatusColor } from "./WorkflowRunDetail.js";

/** Activity lines an Ink panel can afford — see `MAX_RUN_LOG_LINES`. */
export const MAX_AGENT_ACTIVITY_LINES = 10;

/**
 * Poll cadence while the agent runs, matching the background-task output poll.
 */
export const AGENT_ACTIVITY_POLL_MS = 1500;

/** What this agent's Outcome block says, in the order the states degrade. */
export const agentOutcomeText = (agent: WorkflowAgentState): string => {
  // Replayed from a previous run's journal: no subagent ran, so there is no
  // result to preview and no log to tail.
  if (agent.cached) return "来自恢复日志";
  switch (agent.status) {
    case "completed":
      return agent.resultPreview || "已完成";
    case "failed":
      return agent.error || "失败";
    case "skipped":
      return agent.error ? `已被跳过：${agent.error}` : "已被跳过";
    case "interrupted":
      return agent.error || "进程已结束";
    default:
      return "仍在运行";
  }
};

const WorkflowAgentDetail: React.FC<{
  runId: string;
  agent: WorkflowAgentState;
  /**
   * Rows this card may occupy — the panel's body budget once the task header
   * is paid for. The activity viewport gives up lines until the card fits;
   * omitted means "no budget" (the full 10-line tail).
   */
  maxRows?: number;
}> = ({ runId, agent, maxRows }) => {
  const { getWorkflowAgentActivity } = useChat();
  const running = agent.status === "running";

  // 首帧的尾巴直接在初始化器里读：它就是这一帧要说的事实，放进 effect 会先画
  // 一帧「暂无活动」再填上。换 run / 换 agent / 它换了状态时由调用方的 `key`
  // 重挂载这个卡片，于是每个 (run, agent, status) 都恰好读一次。
  //
  // A replayed (`cached`) agent never ran here at all, so its file cannot exist —
  // reading it would be one pointless cross-process call per card.
  const [activity, setActivity] = useState(() =>
    agent.cached ? "" : getWorkflowAgentActivity(runId, agent.index),
  );

  // While it runs, a fixed cadence keeps the tail current. A terminal agent never
  // logs again, so polling it would only repaint the same tail.
  useEffect(() => {
    if (agent.cached || !running) return;
    const timer = setInterval(() => {
      setActivity(getWorkflowAgentActivity(runId, agent.index));
    }, AGENT_ACTIVITY_POLL_MS);
    return () => clearInterval(timer);
  }, [runId, agent.index, agent.cached, running, getWorkflowAgentActivity]);

  const { columns } = useTerminalSize();
  const outcome = agentOutcomeText(agent);
  // A host that cannot read the log answers "", and an older host answered an
  // object — either way there is no activity text to show, not a crash.
  const activityText = typeof activity === "string" ? activity : "";

  // Rows the card spends besides the activity lines: the title, the Prompt
  // block and the Outcome block. Prompt and Outcome wrap, so they are counted
  // by display width at the width they are indented into; the panel's own
  // viewport clamp stays as the backstop.
  const wrappedRows = (text: string) =>
    Math.max(1, Math.ceil(displayWidthOf(text) / Math.max(1, columns - 2)));
  const cardFixedRows =
    1 +
    (agent.promptPreview ? 2 + wrappedRows(agent.promptPreview) : 0) +
    2 +
    wrappedRows(outcome);
  const activityRows =
    maxRows === undefined
      ? MAX_AGENT_ACTIVITY_LINES
      : Math.max(
          1,
          Math.min(
            MAX_AGENT_ACTIVITY_LINES,
            maxRows - cardFixedRows - LOG_BLOCK_CHROME_ROWS,
          ),
        );

  return (
    <>
      <Text>
        <Text color="cyan" bold>
          Agent #{agent.index + 1}
        </Text>{" "}
        {agent.label || agent.agentType || "agent"}
        {" · "}
        <Text color={agentStatusColor(agent.status)}>{agent.status}</Text>
      </Text>

      {agent.promptPreview && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="cyan" bold>
            Prompt:
          </Text>
          <Box marginLeft={2}>
            <Text>{agent.promptPreview}</Text>
          </Box>
        </Box>
      )}

      {/* No log file exists for an agent replayed from the journal, so the block
          is dropped rather than shown empty. An agent that has not written yet
          keeps the old one-row placeholder. */}
      {!agent.cached &&
        (activityText.trim() ? (
          <TaskLogViewport
            text={activityText}
            columns={columns}
            maxRows={activityRows}
            title={`Activity (last ${MAX_AGENT_ACTIVITY_LINES} lines):`}
            titleColor="cyan"
            borderColor="cyan"
          />
        ) : (
          <Box flexDirection="column" marginTop={1}>
            <Text color="cyan" bold>
              Activity (last {MAX_AGENT_ACTIVITY_LINES} lines):
            </Text>
            <Box marginLeft={2}>
              <Text dimColor>暂无活动</Text>
            </Box>
          </Box>
        ))}

      <Box flexDirection="column" marginTop={1}>
        <Text color="cyan" bold>
          Outcome:
        </Text>
        <Box marginLeft={2}>
          <Text color={agentStatusColor(agent.status)}>{outcome}</Text>
        </Box>
      </Box>
    </>
  );
};

export default WorkflowAgentDetail;
