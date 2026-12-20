import React, { useEffect, useReducer, useState } from "react";
import { Box, Text, useInput } from "ink";
import { useChat } from "../contexts/useChat.js";
import { useTerminalSize } from "../contexts/useTerminalSize.js";
import { TASK_OUTPUT_TAIL_LINES } from "../core/index.js";
import {
  backgroundTaskManagerReducer,
  type BackgroundTaskManagerState,
} from "../reducers/backgroundTaskManagerReducer.js";
import WorkflowRunDetail, {
  formatDuration,
  formatTime,
} from "./WorkflowRunDetail.js";
import WorkflowAgentDetail from "./WorkflowAgentDetail.js";
import { ScrolledContent } from "./ScrolledContent.js";
import { LOG_BLOCK_CHROME_ROWS, TaskLogViewport } from "./TaskLogViewport.js";
import { initialWorkflowAgentView } from "../reducers/workflowAgentView.js";
import {
  sortBackgroundTasks,
  taskGroupLabel,
} from "../utils/backgroundTaskGroups.js";

/**
 * A shell task's command on one line for the list row. Multi-line commands are
 * folded so a heredoc cannot push the row (and its selection marker) apart; the
 * full text lives in the detail view's `Command:` line, which the terminal wraps.
 *
 * The row used to show `description` only, and shell tasks carry `command`
 * rather than `description` — so `/tasks` showed no command line at all, in a
 * bash session just as in a PowerShell one.
 */
const COMMAND_ROW_MAX_CHARS = 60;
const foldCommand = (command: string): string =>
  command.replace(/\s+/g, " ").trim();
const oneLineCommand = (command: string): string => {
  const folded = foldCommand(command);
  return folded.length > COMMAND_ROW_MAX_CHARS
    ? folded.slice(0, COMMAND_ROW_MAX_CHARS - 1) + "…"
    : folded;
};

/**
 * Rows the detail panel spends outside its body viewport: the root box's top
 * border and `paddingTop` row (2), the title line (1), the two `gap={1}` rows
 * around the body (2), and the footer line (1).
 */
export const DETAIL_FRAME_ROWS = 6;
/** Rows a workflow save dialog takes when it is open (title, name, scope,
 *  error, plus its gap row). */
export const SAVE_DIALOG_ROWS = 5;
/** Smallest body the detail view lays out, whatever the terminal height. */
export const DETAIL_MIN_BODY_ROWS = 3;

/** The body viewport clips instead of scrolling (no pager keys), so the
 *  measured-rows callback has nothing to drive. */
const NOOP_MEASURED_ROWS = () => {};

export interface BackgroundTaskManagerProps {
  onCancel: () => void;
}

/** Inline save dialog state, opened from a workflow task's detail view. Moved here with the merged
 * panel: the standalone workflow panel was the only place with this action. */
interface SaveDialogState {
  name: string;
  scope: "project" | "user";
  /** Set on a conflict so the next Enter overwrites instead of failing again. */
  overwrite: boolean;
  error?: string;
}

export const BackgroundTaskManager: React.FC<BackgroundTaskManagerProps> = ({
  onCancel,
}) => {
  const {
    backgroundTasks,
    workflowRuns,
    getBackgroundTaskOutput,
    stopBackgroundTask,
    saveWorkflowScript,
  } = useChat();
  const MAX_VISIBLE_ITEMS = 3;

  const [state, dispatch] = useReducer(backgroundTaskManagerReducer, {
    tasks: [],
    selectedIndex: 0,
    viewMode: "list",
    detailTaskId: null,
    detailOutput: null,
    agentView: initialWorkflowAgentView,
    pendingEffect: null,
  } as BackgroundTaskManagerState);
  const [saveDialog, setSaveDialog] = useState<SaveDialogState | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const { rows: terminalRows, columns: terminalColumns } = useTerminalSize();

  // Handle pending effects
  useEffect(() => {
    if (!state.pendingEffect) return;

    const effect = state.pendingEffect;
    dispatch({ type: "CLEAR_PENDING_EFFECT" });

    switch (effect.type) {
      case "CANCEL":
        onCancel();
        break;
      case "STOP_TASK":
        stopBackgroundTask(effect.taskId);
        break;
    }
  }, [state.pendingEffect, onCancel, stopBackgroundTask]);

  const {
    tasks,
    selectedIndex,
    viewMode,
    detailTaskId,
    detailOutput,
    agentView,
  } = state;

  // The open workflow run, when the selected task is a workflow: the panel is
  // the only place that joins a task id onto the run list (a workflow task's id
  // IS its run id), so the agent keys are dispatched with its agent count.
  const openWorkflowRun =
    viewMode === "detail" && detailTaskId
      ? tasks.find((t) => t.id === detailTaskId)?.type === "workflow"
        ? (workflowRuns.find((r) => r.runId === detailTaskId) ?? null)
        : null
      : null;

  // Workflow runs keyed by task id for the list rows: the run carries the
  // 「运行过大」 flag the deleted workflow panel used to show。
  const runByTaskId = new Map(workflowRuns.map((r) => [r.runId, r]));

  // Convert backgroundTasks to local Task format. 顺序在这里就排好：列表按任务
  // 类型分组、组内运行中在前，而选中是按下标走的，顺序和下标必须一致。
  useEffect(() => {
    dispatch({
      type: "SET_TASKS",
      tasks: sortBackgroundTasks(
        backgroundTasks.map((task) => ({
          id: task.id,
          type: task.type,
          command: task.command,
          description: task.description,
          status: task.status,
          startTime: task.startTime,
          exitCode: task.exitCode,
          runtime: task.runtime,
          outputPath: task.outputPath,
        })),
      ),
    });
  }, [backgroundTasks]);

  // Load detail output for selected task
  useEffect(() => {
    if (viewMode === "detail" && detailTaskId) {
      const output = getBackgroundTaskOutput(detailTaskId);
      dispatch({ type: "SET_DETAIL_OUTPUT", output });
    }
  }, [viewMode, detailTaskId, getBackgroundTaskOutput]);

  // Calculate visible window
  const startIndex = Math.max(
    0,
    Math.min(
      selectedIndex - Math.floor(MAX_VISIBLE_ITEMS / 2),
      Math.max(0, tasks.length - MAX_VISIBLE_ITEMS),
    ),
  );
  const visibleTasks = tasks.slice(startIndex, startIndex + MAX_VISIBLE_ITEMS);

  const submitSave = async () => {
    if (!saveDialog || !openWorkflowRun) return;
    try {
      const saved = await saveWorkflowScript(openWorkflowRun.runId, {
        name: saveDialog.name,
        scope: saveDialog.scope,
        overwrite: saveDialog.overwrite,
      });
      setSaveDialog(null);
      setSaveNotice(`Saved "${saved.name}" to ${saved.path}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSaveDialog((current) =>
        current
          ? {
              ...current,
              error: message,
              // A name conflict is the one failure the user can resolve right
              // here: the next Enter overwrites.
              overwrite: message.includes("already exists")
                ? true
                : current.overwrite,
            }
          : current,
      );
    }
  };

  useInput((input, key) => {
    // The save dialog owns the keyboard while it is open, so typing a name
    // never triggers the list/detail shortcuts underneath.
    if (saveDialog) {
      if (key.escape) {
        setSaveDialog(null);
        return;
      }
      if (key.tab) {
        setSaveDialog((current) =>
          current
            ? {
                ...current,
                scope: current.scope === "project" ? "user" : "project",
                error: undefined,
              }
            : current,
        );
        return;
      }
      if (key.return) {
        void submitSave();
        return;
      }
      if (key.backspace || key.delete) {
        setSaveDialog((current) =>
          current
            ? {
                ...current,
                name: current.name.slice(0, -1),
                error: undefined,
              }
            : current,
        );
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setSaveDialog((current) =>
          current
            ? { ...current, name: current.name + input, error: undefined }
            : current,
        );
      }
      return;
    }

    // `s` only exists where a workflow run backs the selected task: the script
    // library entry point lives in CLI only。
    if (openWorkflowRun && input === "s") {
      setSaveNotice(null);
      setSaveDialog({
        name: openWorkflowRun.meta.name,
        scope: "project",
        overwrite: false,
      });
      return;
    }

    dispatch({
      type: "HANDLE_KEY",
      input,
      key,
      workflowAgentCount: openWorkflowRun?.agents?.length ?? 0,
    });
  });

  if (viewMode === "detail" && detailTaskId && detailOutput) {
    const task = tasks.find((t) => t.id === detailTaskId);
    if (!task) {
      dispatch({ type: "RESET_DETAIL" });
      return null;
    }

    // A workflow background task's id IS its run id, so a workflow task can show
    // real progress instead of the (always empty) text output. Absent run (e.g.
    // the session was cleared) falls back to the plain task detail below.
    const selectedRun = openWorkflowRun;

    // The agent card replaces the run detail.
    const openAgent =
      selectedRun && agentView.openIndex !== null
        ? ((selectedRun.agents ?? [])[agentView.openIndex] ?? null)
        : null;

    // Height budget. The detail view used to grow with its output: 10 stdout
    // lines plus a single stderr line already made a 41-row frame on a 24-row
    // terminal, and Ink answers an over-tall frame by clearing the screen and
    // redrawing it every frame. So the rows left after the frame and any open
    // dialog become a hard ceiling for the body viewport, and everything inside
    // is sized from what remains after the metadata: the shell log blocks split
    // it, the workflow lists and log blocks shrink themselves to it.
    // Each extra root child costs its rows plus the `gap={1}` row above it.
    const dialogRows =
      (saveDialog ? SAVE_DIALOG_ROWS : 0) + (saveNotice ? 2 : 0);
    const detailBodyRows = Math.max(
      DETAIL_MIN_BODY_ROWS,
      terminalRows - DETAIL_FRAME_ROWS - dialogRows,
    );
    // Metadata rows: type, description, command, and for a shell task the
    // status / started / log-file trio. A wrapped command or description is not
    // counted — the viewport clip is the backstop for that.
    const metaRows =
      1 +
      (task.description ? 1 : 0) +
      (task.command ? 1 : 0) +
      (selectedRun ? 0 : 2 + (task.outputPath ? 1 : 0));
    // Rows left for the content under the metadata.
    const contentRows = Math.max(1, detailBodyRows - metaRows);
    const logBlocks =
      (detailOutput.stdout ? 1 : 0) + (detailOutput.stderr ? 1 : 0);
    const shellLogRows =
      logBlocks === 0
        ? 0
        : Math.max(
            1,
            Math.min(
              TASK_OUTPUT_TAIL_LINES,
              Math.floor(
                (contentRows - logBlocks * LOG_BLOCK_CHROME_ROWS) / logBlocks,
              ),
            ),
          );

    return (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor="cyan"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        paddingTop={1}
        gap={1}
      >
        <Box>
          <Text color="cyan" bold>
            Background Task Details: {task.id}
          </Text>
        </Box>

        {/* The body viewport clips at the row budget above; it is not bound
            to scroll keys, so metadata and content share one ceiling and the
            frame never grows past the terminal. */}
        <ScrolledContent
          visibleRows={detailBodyRows}
          scrollOffset={0}
          onMeasuredRows={NOOP_MEASURED_ROWS}
        >
          <Box flexDirection="column">
            <Box flexDirection="column">
              <Box>
                <Text>
                  <Text color="blue">Type:</Text> {task.type}
                </Text>
              </Box>
              {task.description && (
                <Box>
                  <Text>
                    <Text color="blue">Description:</Text> {task.description}
                  </Text>
                </Box>
              )}
              {task.command && (
                <Box>
                  <Text>
                    <Text color="blue">Command:</Text> ${" "}
                    {foldCommand(task.command)}
                  </Text>
                </Box>
              )}
              {/* With the run block below, the task's own status and start time
              would repeat it — the run is the authority on how far the
              workflow got. The header keeps only what identifies the task. */}
              {!selectedRun && (
                <>
                  <Box>
                    <Text>
                      <Text color="blue">Status:</Text> {task.status}
                      {task.exitCode !== undefined &&
                        ` (exit code: ${task.exitCode})`}
                    </Text>
                  </Box>
                  <Box>
                    <Text>
                      <Text color="blue">Started:</Text>{" "}
                      {formatTime(task.startTime)}
                      {task.runtime !== undefined && (
                        <Text>
                          {" "}
                          | <Text color="blue">Runtime:</Text>{" "}
                          {formatDuration(task.runtime)}
                        </Text>
                      )}
                    </Text>
                  </Box>
                  {task.outputPath && (
                    <Box>
                      <Text>
                        <Text color="blue">Log File:</Text> {task.outputPath}
                      </Text>
                    </Box>
                  )}
                </>
              )}
            </Box>

            {openAgent && selectedRun ? (
              // 每次换 agent / 换 run / 它换状态都重挂载：卡片首帧的日志尾巴是在
              // `useState` 初始化器里读的，重挂载就是「重读一次」—— 与原先那个
              // effect 在同样的三种变化上重跑等价（也保住了 agent 停下时补读一次
              // 最终那段日志）。
              <Box flexDirection="column">
                <WorkflowAgentDetail
                  key={`${selectedRun.runId}\u0000${openAgent.index}\u0000${openAgent.status}`}
                  runId={selectedRun.runId}
                  agent={openAgent}
                  maxRows={contentRows}
                />
              </Box>
            ) : selectedRun ? (
              <Box flexDirection="column">
                <WorkflowRunDetail
                  run={selectedRun}
                  maxRows={contentRows}
                  agentSelectionIndex={
                    (selectedRun.agents ?? []).length > 0
                      ? agentView.selectedIndex
                      : undefined
                  }
                />
              </Box>
            ) : (
              <>
                {detailOutput.stdout && (
                  <TaskLogViewport
                    text={detailOutput.stdout}
                    columns={terminalColumns}
                    maxRows={shellLogRows}
                    title="OUTPUT (last 10 lines):"
                    titleColor="green"
                    borderColor="green"
                  />
                )}

                {detailOutput.stderr && (
                  <TaskLogViewport
                    text={detailOutput.stderr}
                    columns={terminalColumns}
                    maxRows={shellLogRows}
                    title="ERRORS:"
                    titleColor="red"
                    borderColor="red"
                    textColor="red"
                  />
                )}
              </>
            )}
          </Box>
        </ScrolledContent>

        {saveDialog && (
          <Box flexDirection="column">
            <Text color="cyan">Save dynamic workflow</Text>
            <Text>
              Name: {saveDialog.name}
              <Text color="cyan">▏</Text>
            </Text>
            <Text dimColor>Scope: {saveDialog.scope} · Tab to switch</Text>
            {saveDialog.error && <Text color="red">{saveDialog.error}</Text>}
          </Box>
        )}

        {saveNotice && <Text color="green">{saveNotice}</Text>}

        <Box>
          <Text dimColor>
            {saveDialog
              ? "Enter save · Tab scope · Esc cancel"
              : openAgent
                ? "Esc back to run detail"
                : `${selectedRun && (selectedRun.agents ?? []).length > 0 ? "↑/↓ agent · Enter agent detail · " : ""}${task.status === "running" ? "k to stop · " : ""}${selectedRun ? "s save script · " : ""}Esc to go back`}
          </Text>
        </Box>
      </Box>
    );
  }

  if (!backgroundTasks) {
    return (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor="cyan"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        paddingTop={1}
      >
        <Text color="cyan" bold>
          Background Tasks
        </Text>
        <Text>Background tasks not available</Text>
        <Text dimColor>Press Escape to close</Text>
      </Box>
    );
  }

  if (tasks.length === 0) {
    return (
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor="cyan"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        paddingTop={1}
      >
        <Text color="cyan" bold>
          Background Tasks
        </Text>
        <Text>No background tasks found</Text>
        <Text dimColor>Press Escape to close</Text>
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor="cyan"
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      paddingTop={1}
      gap={1}
    >
      <Box>
        <Text color="cyan" bold>
          Background Tasks
        </Text>
      </Box>
      <Text dimColor>Select a task to view details</Text>

      <Box flexDirection="column">
        {visibleTasks.map((task, index) => {
          const actualIndex = startIndex + index;
          const isSelected = actualIndex === selectedIndex;
          // The run is only present for workflow tasks (id == runId); its
          // size flag is the 「运行过大」 marker the deleted workflow panel
          // showed on its rows.
          const run =
            task.type === "workflow" ? runByTaskId.get(task.id) : null;
          // 组标题只打在这一组的第一个任务上：窗口滑动后首项可能落在某组中间，
          // 那时它上面被切掉的行本来就属于同一组，不必再打一次。
          const previousTask = actualIndex > 0 ? tasks[actualIndex - 1] : null;
          const groupLabel =
            previousTask?.type === task.type ? null : taskGroupLabel(task.type);
          return (
            <Box key={task.id} flexDirection="column">
              {groupLabel && (
                <Text dimColor>
                  <Text bold>{`  ${groupLabel}`}</Text> (
                  {tasks.filter((t) => t.type === task.type).length})
                </Text>
              )}
              <Text
                color={isSelected ? "black" : "white"}
                backgroundColor={isSelected ? "cyan" : undefined}
              >
                {isSelected ? "▶ " : "  "}
                {actualIndex + 1}. [{task.id}] {task.type}
                {task.description
                  ? `: ${task.description}`
                  : task.command
                    ? `: $ ${oneLineCommand(task.command)}`
                    : ""}
                <Text
                  color={
                    task.status === "running"
                      ? "green"
                      : task.status === "completed"
                        ? "blue"
                        : "red"
                  }
                >
                  {" "}
                  ({task.status})
                </Text>
                {run?.sizeWarning && <Text color="yellow"> ⚠ Large</Text>}
              </Text>
              {isSelected && (
                <Box marginLeft={4} flexDirection="column">
                  <Text color="gray" dimColor>
                    {task.outputPath ? (
                      <Text>
                        <Text color="blue">Log File:</Text> {task.outputPath}
                      </Text>
                    ) : (
                      `Started: ${formatTime(task.startTime)}`
                    )}
                    {task.runtime !== undefined &&
                      ` | Runtime: ${formatDuration(task.runtime)}`}
                    {task.exitCode !== undefined && ` | Exit: ${task.exitCode}`}
                  </Text>
                </Box>
              )}
            </Box>
          );
        })}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>
          ↑/↓ to select · Enter to view ·{" "}
          {tasks[selectedIndex]?.status === "running" ? "k to stop · " : ""}Esc
          to close
        </Text>
      </Box>
    </Box>
  );
};
