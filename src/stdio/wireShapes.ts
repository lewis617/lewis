/**
 * Notification payload shapes for the daemon protocol (`lewis --daemon <socket>`).
 *
 * `AgentBridge` puts the agent's callbacks straight onto the wire, so every
 * frame it emits is built from this table: a method name and the fields of its
 * payload are defined once.
 *
 * Explicit picks rather than spreads: a field added to an SDK callback does not
 * silently join the wire.
 */

import type { BackgroundTask, BackgroundTaskSummary } from "../core/index.js";

/**
 * Context-window usage as the percentage the ring renders: `used / window`.
 *
 * Same denominator as the `/context` panel's `usedPercent`, so the ring and the panel can never
 * disagree about one session — one of those two numbers being 57% while the
 * other said 47% is exactly what this split fixes. The cost is that the ring
 * tops out below 100 in practice: auto-compaction fires at 83.5% of a 200k
 * window. 0 when the cap is unknown.
 */
export function ringPercentOf(tokens: number, contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.min(100, Math.round((tokens / contextWindow) * 100));
}

/** The shapes the bridge puts on the wire, keyed by the method they ride under. */
export const wireShapes = {
  loadingChange: (loading: boolean, latestTotalTokens?: number) => ({
    loading,
    ...(latestTotalTokens === undefined ? {} : { latestTotalTokens }),
  }),
} as const;

/**
 * A background task (shell / subagent / workflow) as it may travel: the
 * serializable half of `BackgroundTask`.
 *
 * A shape, hence this table's business — the bridge reads the list off the agent
 * on every snapshot (`getSessionInfo`) and every `backgroundTasksChange` push.
 * The fields dropped here are the reasons it exists: `process` (a `ChildProcess`)
 * and `onStop` (a function) cannot go over the wire, and the full
 * `stdout`/`stderr` are not shipped per task.
 */
export function toBackgroundTaskSummaries(
  tasks: BackgroundTask[],
): BackgroundTaskSummary[] {
  return tasks.map((task) => ({
    id: task.id,
    type: task.type,
    status: task.status,
    startTime: task.startTime,
    endTime: task.endTime,
    command: task.command,
    description: task.description,
    exitCode: task.exitCode,
    runtime: task.runtime,
    outputPath: task.outputPath,
  }));
}
