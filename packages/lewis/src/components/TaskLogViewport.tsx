import React, { useMemo } from "react";
import { Box, Text } from "ink";
import {
  formatByteSize,
  tailForDisplay,
  TASK_OUTPUT_TAIL_LINES,
} from "../core/index.js";

/** Columns a log block spends on its borders (2) and `paddingX={1}` (2). */
export const LOG_VIEWPORT_INNER_INSET = 4;
/** Rows a log block spends besides its content lines: top margin, the title
 *  row carrying the "Showing …" notice, and the two borders. Used by callers
 *  that budget rows. */
export const LOG_BLOCK_CHROME_ROWS = 4;

export interface TaskLogViewportProps {
  /** Raw output to show the tail of (ANSI, `\r` and width are handled here). */
  text: string;
  /** Terminal columns available to the panel; this block's own border and
   *  padding are subtracted before the width cap is applied. */
  columns: number;
  /** Largest number of content rows the block may use, capped at
   *  {@link TASK_OUTPUT_TAIL_LINES}. */
  maxRows: number;
  title: string;
  titleColor?: string;
  borderColor?: string;
  textColor?: string;
}

/**
 * Fixed-height tail view for a task's output.
 *
 * Mirrors Claude Code's `/tasks` shell detail: at most the last 8 KiB / last 10
 * lines, one row per line (no wrapping — an over-wide line is cut from the left
 * behind a "…"), inside a bordered box whose `height` is fixed to the rows it
 * actually shows, with `overflow="hidden"` as a hard stop. A panel has no pager,
 * so the frame is bounded by construction: a single 200 KB line, thousands of
 * lines or a `\r` progress bar cannot make Ink render a taller frame than the
 * terminal (which would make it clear and redraw the whole screen every frame).
 * "Showing N lines of X" (on the title row) says what was kept.
 */
export const TaskLogViewport: React.FC<TaskLogViewportProps> = ({
  text,
  columns,
  maxRows,
  title,
  titleColor = "green",
  borderColor = "green",
  textColor,
}) => {
  const contentRows = Math.max(1, Math.min(TASK_OUTPUT_TAIL_LINES, maxRows));
  const innerColumns = Math.max(1, columns - LOG_VIEWPORT_INNER_INSET);

  const view = useMemo(
    () =>
      tailForDisplay(text, {
        maxLines: contentRows,
        maxColumns: innerColumns,
      }),
    [text, contentRows, innerColumns],
  );

  const shownRows = Math.max(1, view.lines.length);
  const notice = `Showing ${view.lines.length} ${
    view.lines.length === 1 ? "line" : "lines"
  }${view.truncated ? ` of ${formatByteSize(view.sourceBytes)}` : ""}`;

  return (
    <Box flexDirection="column" marginTop={1}>
      {/* Title and notice share one row, clipped rather than wrapped: the row
          budget counts one row for them no matter how narrow the terminal is. */}
      <Text wrap="truncate-end">
        <Text color={titleColor} bold>
          {title}
        </Text>
        <Text dimColor> {notice}</Text>
      </Text>
      <Box
        borderStyle="single"
        borderColor={borderColor}
        paddingX={1}
        flexDirection="column"
        height={shownRows + 2}
        overflow="hidden"
        flexShrink={0}
      >
        <Box flexDirection="column" flexShrink={0}>
          {view.lines.length > 0 ? (
            // A tail slice: the row is the only identity a line has here.
            view.lines.map((line, index) => (
              <Text key={index} color={textColor} wrap="truncate-end">
                {line || " "}
              </Text>
            ))
          ) : (
            <Text dimColor>(no output)</Text>
          )}
        </Box>
      </Box>
    </Box>
  );
};

TaskLogViewport.displayName = "TaskLogViewport";
