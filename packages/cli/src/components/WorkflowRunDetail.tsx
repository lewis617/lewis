/**
 * WorkflowRunDetail - one workflow run's own fields, rendered for the terminal.
 *
 * Rendered by the CLI's background-task panel when the selected task is a
 * workflow (a workflow background task's id IS its run id, so the panel joins on
 * it); `/workflows` opens that same panel (2026-11-18: the standalone workflow
 * panel is gone). One component, so the two commands cannot disagree about what
 * a run's progress looks like.
 *
 * Fields, order and zero-value rules stay fixed so every entry shows the same
 * progress; the carrier is Ink text lines. A panel has no pager, so nothing
 * here may grow with the run: the log block is a fixed-height tail viewport
 * (last 8 KiB / last 10 lines, "Showing N lines of X") and the failures,
 * phases and agents lists are windowed. The panel's own body viewport clips at
 * the terminal's row budget, so a run with hundreds of phases or agents cannot
 * render a frame taller than the terminal.
 */

import React from "react";
import { Box, Text } from "ink";
import type { WorkflowRun, WorkflowAgentState } from "../core/index.js";
import { useTerminalSize } from "../contexts/useTerminalSize.js";
import { formatTokens } from "../utils/formatTokens.js";
import { LOG_BLOCK_CHROME_ROWS, TaskLogViewport } from "./TaskLogViewport.js";
import {
  WORKFLOW_SIZE_WARNING_AGENTS,
  WORKFLOW_SIZE_WARNING_TOKENS,
} from "../core/constants/index.js";

export const formatDuration = (ms: number): string => {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
};

export const formatTime = (timestamp: number): string => {
  return new Date(timestamp).toLocaleTimeString();
};

export const workflowStatusColor = (
  status: WorkflowRun["status"],
): "green" | "blue" | "red" | "yellow" => {
  switch (status) {
    case "running":
      return "green";
    case "completed":
      return "blue";
    case "failed":
    case "aborted":
      return "red";
    case "paused":
      return "yellow";
  }
};

/**
 * Log lines rendered. Same convention as this panel's OUTPUT block: the last 10
 * lines, inside a fixed-height viewport — a workflow that logs inside a loop
 * can hold hundreds of retained lines, and none of them may make the frame
 * taller.
 */
export const MAX_RUN_LOG_LINES = 10;

/**
 * Windows for the run's unbounded lists. A run can schedule hundreds of agents
 * and log one phase per step; rendering every row pushed the run's own fields
 * and its logs off the terminal. Overflow is counted, not hidden: the agent
 * list keeps the highlighted agent on screen.
 */
export const MAX_RUN_FAILURES_SHOWN = 3;
export const MAX_RUN_PHASES_SHOWN = 5;
export const MAX_RUN_AGENTS_VISIBLE = 5;

/** Status colour for one agent's row / card (same palette as the run's). */
export const agentStatusColor = (
  status: WorkflowAgentState["status"],
): "green" | "blue" | "red" | "yellow" => {
  switch (status) {
    case "running":
      return "green";
    case "completed":
      return "blue";
    case "failed":
    case "interrupted":
      return "red";
    case "skipped":
      return "yellow";
  }
};

const WorkflowRunDetail: React.FC<{
  run: WorkflowRun;
  /**
   * Highlighted agent row (the CLI's ↑/↓ selection). Left out when the panel
   * has no agent drill-down — the list still renders, just without a cursor.
   */
  agentSelectionIndex?: number;
  /**
   * Rows this detail may occupy — the panel's body budget once the task header
   * is paid for. Sections shrink (never below one row, always leaving a "+N
   * more" hint) until the whole run fits; omitted means "no budget", i.e. the
   * fixed windows plus the full log tail.
   */
  maxRows?: number;
}> = ({ run, agentSelectionIndex, maxRows }) => {
  // The thresholds the run was actually judged against: they can be overridden
  // through `LEWIS_WORKFLOW_SIZE_WARNING_*`, and printing the constants then
  // would name a number that never applied.
  const limits = run.sizeLimits ?? {
    agents: WORKFLOW_SIZE_WARNING_AGENTS,
    tokens: WORKFLOW_SIZE_WARNING_TOKENS,
  };
  const elapsed = run.endTime
    ? run.endTime - run.startTime
    : Date.now() - run.startTime;
  const logs = run.logs ?? [];
  const failures = run.failures ?? [];
  const { columns } = useTerminalSize();

  const agents = run.agents ?? [];

  // Row budget. Every section below is bounded by a constant window, and with
  // `maxRows` those windows are shrunk until the whole run fits the panel's
  // body: phases first (per-step detail), then agent rows, then the log tail,
  // and failures last (they are the error being reported). A shrunk section
  // always leaves a "+N more" line, so the panel clamps a complete layout
  // instead of cutting through a bordered box.
  const fieldRows =
    1 + // Run ID
    (run.meta.description ? 1 : 0) +
    1 + // Status
    1 + // Started | Duration
    1 + // Agents | Tokens
    (run.sizeWarning ? 1 : 0) +
    1 + // Script
    (run.error ? 1 : 0);

  let failuresShown = Math.min(failures.length, MAX_RUN_FAILURES_SHOWN);
  let phasesShown = Math.min(run.phases.length, MAX_RUN_PHASES_SHOWN);
  let agentsShown = Math.min(agents.length, MAX_RUN_AGENTS_VISIBLE);
  let logLines = Math.min(logs.length, MAX_RUN_LOG_LINES);

  /** Window of the agent list that keeps `agentSelectionIndex` on screen. */
  const agentWindowFor = (shown: number) => {
    const size = Math.min(agents.length, Math.max(1, shown));
    const start = Math.max(
      0,
      Math.min(
        agents.length - size,
        (agentSelectionIndex ?? 0) - Math.floor(size / 2),
      ),
    );
    return { size, start, above: start, below: agents.length - start - size };
  };

  const rowsUsed = (): number => {
    let total = fieldRows;
    if (failures.length > 0) {
      total += 2 + failuresShown + (failuresShown < failures.length ? 1 : 0);
    }
    if (run.phases.length > 0) {
      total += 2 + phasesShown + (phasesShown < run.phases.length ? 1 : 0);
    }
    if (agents.length > 0) {
      const window = agentWindowFor(agentsShown);
      total +=
        2 +
        window.size +
        (window.above > 0 ? 1 : 0) +
        (window.below > 0 ? 1 : 0);
    }
    if (logs.length > 0) {
      total += LOG_BLOCK_CHROME_ROWS + logLines;
    }
    return total;
  };

  if (maxRows !== undefined) {
    const shrinkers: Array<{
      at: () => number;
      floor: number;
      by: (n: number) => void;
    }> = [
      { at: () => phasesShown, floor: 0, by: (n) => (phasesShown = n) },
      { at: () => agentsShown, floor: 1, by: (n) => (agentsShown = n) },
      { at: () => logLines, floor: 1, by: (n) => (logLines = n) },
      { at: () => failuresShown, floor: 1, by: (n) => (failuresShown = n) },
    ];
    let progressed = true;
    while (rowsUsed() > maxRows && progressed) {
      progressed = false;
      for (const shrinker of shrinkers) {
        if (rowsUsed() <= maxRows) break;
        const next = shrinker.at() - 1;
        if (next < shrinker.floor) continue;
        shrinker.by(next);
        progressed = true;
      }
    }
  }

  const agentWindow = agentWindowFor(agentsShown);
  const hiddenFailures = failures.length - failuresShown;
  const hiddenPhases = run.phases.length - phasesShown;

  return (
    <>
      <Box flexDirection="column" gap={0}>
        <Box>
          <Text>
            <Text color="blue">Run ID:</Text> {run.runId}
          </Text>
        </Box>
        {run.meta.description && (
          <Box>
            <Text>
              <Text color="blue">Description:</Text> {run.meta.description}
            </Text>
          </Box>
        )}
        <Box>
          <Text>
            <Text color="blue">Status:</Text>{" "}
            <Text color={workflowStatusColor(run.status)}>{run.status}</Text>
          </Text>
        </Box>
        <Box>
          <Text>
            <Text color="blue">Started:</Text> {formatTime(run.startTime)}
            {run.endTime && (
              <Text>
                {" "}
                | <Text color="blue">Ended:</Text> {formatTime(run.endTime)}
              </Text>
            )}
            {" | "}
            <Text color="blue">Duration:</Text> {formatDuration(elapsed)}
          </Text>
        </Box>
        <Box>
          <Text>
            <Text color="blue">Agents:</Text> {run.totalAgents} {" | "}
            <Text color="blue">Tokens:</Text> {formatTokens(run.totalTokens)}
          </Text>
        </Box>
        {/* Oversized marker: the run is bigger
            than the thresholds, which is the human's cue to stop it — the model
            is never told, so this line has to carry the scale and the
            thresholds itself. Stopping stays with this panel's own affordance
            (the footer's `k`), so the line only names it when the run is still
            running and there is something to stop. */}
        {run.sizeWarning && (
          <Box>
            <Text color="yellow">
              ⚠ Large run: {run.scheduledAgents ?? run.totalAgents} agents /{" "}
              {formatTokens(run.totalTokens)} tokens — over the {limits.agents}{" "}
              agents / {formatTokens(limits.tokens)} tokens threshold.
              {run.status === "running" && " Press k to stop it."}
            </Text>
          </Box>
        )}
        <Box>
          <Text>
            <Text color="blue">Script:</Text> {run.scriptPath}
          </Text>
        </Box>
        {run.error && (
          <Box>
            <Text color="red">
              <Text color="blue">Error:</Text> {run.error}
            </Text>
          </Box>
        )}
      </Box>

      {failures.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="red" bold>
            Failures:
          </Text>
          {failures.slice(0, failuresShown).map((failure, i) => (
            <Box key={i} marginLeft={2}>
              <Text color="red">{failure}</Text>
            </Box>
          ))}
          {hiddenFailures > 0 && (
            <Box marginLeft={2}>
              <Text dimColor>… +{hiddenFailures} more failures</Text>
            </Box>
          )}
        </Box>
      )}

      {/* Only render a section that has content: an empty "Phases:" / "Logs:"
          block reads as missing data rather than "nothing happened yet". */}
      {run.phases.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="cyan" bold>
            Phases:
          </Text>
          {run.phases.slice(0, phasesShown).map((phase, i) => (
            <Box key={i} marginLeft={2}>
              <Text>
                <Text color="blue">{phase.title}</Text>
                {" — "}
                {phase.agentCount} agents | {formatTokens(phase.tokens)} tokens
                | {formatDuration(phase.elapsed)}
              </Text>
            </Box>
          ))}
          {hiddenPhases > 0 && (
            <Box marginLeft={2}>
              <Text dimColor>… +{hiddenPhases} more phases</Text>
            </Box>
          )}
        </Box>
      )}

      {/* Agent list: one row per started agent, windowed around the selection.
          A run without any drops the block — an empty "Agents:" title reads as
          missing data. */}
      {agents.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="cyan" bold>
            Agents:
          </Text>
          {agentWindow.above > 0 && (
            <Box marginLeft={2}>
              <Text dimColor>↑ {agentWindow.above} more</Text>
            </Box>
          )}
          {agents
            .slice(agentWindow.start, agentWindow.start + agentWindow.size)
            .map((agent, offset) => {
              const position = agentWindow.start + offset;
              const selected = position === agentSelectionIndex;
              // Duration reads only when both ends exist: a running agent's
              // elapsed time would otherwise freeze at whatever frame drew it.
              const duration =
                agent.startTime !== undefined && agent.endTime !== undefined
                  ? formatDuration(agent.endTime - agent.startTime)
                  : "";
              // Zero counts are dropped so an agent that has not called a tool
              // yet does not claim "0 tools".
              const meta = [
                agent.tokens ? `${formatTokens(agent.tokens)} tokens` : "",
                agent.toolUses
                  ? `${agent.toolUses} ${agent.toolUses === 1 ? "tool" : "tools"}`
                  : "",
                duration,
              ].filter(Boolean);
              return (
                <Box key={agent.index} marginLeft={2}>
                  <Text>
                    {selected ? "▶ " : "  "}
                    {agent.index + 1}.{" "}
                    <Text color="blue">
                      {agent.label || agent.agentType || "agent"}
                    </Text>
                    {" · "}
                    <Text color={agentStatusColor(agent.status)}>
                      {agent.status}
                    </Text>
                    {meta.length > 0 && ` · ${meta.join(" · ")}`}
                  </Text>
                </Box>
              );
            })}
          {agentWindow.below > 0 && (
            <Box marginLeft={2}>
              <Text dimColor>↓ {agentWindow.below} more</Text>
            </Box>
          )}
        </Box>
      )}

      {logs.length > 0 && (
        <TaskLogViewport
          text={logs.join("\n")}
          columns={columns}
          maxRows={logLines}
          title={`Logs (last ${MAX_RUN_LOG_LINES} lines):`}
          titleColor="cyan"
          borderColor="cyan"
        />
      )}
    </>
  );
};

export default WorkflowRunDetail;
