/**
 * POSIX process-tree inspection and token-guarded signalling for the daemon
 * supervisor's worker cleanup.
 *
 * The supervisor's session workers are detached process-group leaders, so the
 * process group covers ordinary children and sandbox bridges. A descendant can
 * still escape that group with `setsid` (or by becoming a new session leader),
 * and after the worker exits its parent chain is reparented to init. This
 * module handles both gaps:
 *
 * - Enumerate processes with `ps -A -o pid= -o ppid= -o pgid= -o sid/sess=`
 *   (bounded by a short timeout) and collect the worker's same-pgid members
 *   plus every recursive ppid descendant.
 * - Remember each pid together with its process start token (`/proc/<pid>/stat`
 *   starttime on Linux, `ps -o lstart= -p` with `LC_ALL=C TZ=UTC` elsewhere).
 *   A signal is only sent to a pid whose current token still matches the
 *   recorded one, and `kill(-pgid)` is only used when the leader's token still
 *   matches (or no token was recorded at all on a platform without one).
 * - If `ps` is unavailable or times out, the caller keeps the legacy
 *   `kill(-pid)` / direct-pid fallback; enumeration failure never blocks
 *   cleanup.
 *
 * Windows is out of scope here: the supervisor keeps its `taskkill /pid /T /F`
 * path there.
 */

import * as fs from "node:fs";
import {
  execFileAsyncHidden,
  spawnSyncHidden,
} from "../core/utils/execFileHidden.js";
import { parseProcStat } from "../core/utils/processGroupProbe.js";

export const DEFAULT_PROCESS_TABLE_TIMEOUT_MS = 500;
export const DEFAULT_START_TOKEN_TIMEOUT_MS = 500;

export interface ProcessTableEntry {
  pid: number;
  ppid: number;
  pgid: number;
  sid?: number;
}

export interface ProcessTableResult {
  entries: ProcessTableEntry[];
  /** True when `ps` failed, timed out or produced no usable rows. */
  psFailed: boolean;
}

export interface ProcessTableReadOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Never include the caller itself in a table; defaults to `process.pid`. */
  excludePid?: number;
  /** Test seam: override how `ps` is executed. */
  runPs?: (args: readonly string[], timeoutMs: number) => Promise<string>;
}

export interface ProcessTreeOperations {
  platform: NodeJS.Platform;
  listProcesses(): Promise<ProcessTableResult>;
  readStartToken(pid: number): Promise<string | undefined>;
  /** Positive-pid signal (`process.kill(pid, signal)`). */
  kill(pid: number, signal: NodeJS.Signals): void;
  /** Process-group signal (`process.kill(-pgid, signal)`). */
  killGroup(pgid: number, signal: NodeJS.Signals): void;
  /** Liveness fallback when no start token is available. */
  isPidAlive(pid: number): boolean;
}

export interface ProcessTreeSnapshot {
  rootPid: number;
  pgid: number;
  /** Start token captured at spawn/while the leader was alive. */
  leaderToken?: string;
  /** pid → start token recorded at discovery time (may be undefined). */
  members: Map<number, string | undefined>;
  /** Set when the root pid now belongs to a different process. */
  leaderTokenMismatch?: boolean;
  /** Result of the most recent process-table scan. */
  lastScanFailed?: boolean;
}

export type ProcessTreeCaptureMode = "full" | "group";

export interface CaptureProcessTreeOptions {
  mode?: ProcessTreeCaptureMode;
  excludePid?: number;
}

export interface SignalProcessTreeOptions {
  excludePid?: number;
  /** Restrict individual signalling to these pids (reenforcement scans). */
  onlyPids?: Iterable<number>;
  /** Send the process-group signal too; defaults to true. */
  group?: boolean;
}

export interface SignalProcessTreeResult {
  groupSignaled: boolean;
  signaledPids: number[];
  skippedPids: number[];
  leaderTokenMismatch: boolean;
  psFailed: boolean;
}

function isUsablePid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1;
}

function isExcludedPid(pid: number, excludePid: number | undefined): boolean {
  return pid <= 1 || (excludePid !== undefined && pid === excludePid);
}

/** Parse `ps -A -o pid= -o ppid= -o pgid= [-o sid=]` output defensively. */
export function parseProcessTable(
  output: string,
  options: { excludePid?: number } = {},
): ProcessTableEntry[] {
  const excludePid = options.excludePid ?? process.pid;
  const entries = new Map<number, ProcessTableEntry>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)(?:\s+(\S+))?\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    if (
      !Number.isSafeInteger(pid) ||
      !Number.isSafeInteger(ppid) ||
      !Number.isSafeInteger(pgid) ||
      ppid < 0 ||
      pgid < 0 ||
      pid <= 1 ||
      pid === excludePid
    ) {
      continue;
    }
    let sid: number | undefined;
    if (match[4] !== undefined) {
      const parsedSid = Number(match[4]);
      if (!Number.isSafeInteger(parsedSid) || parsedSid < 0) continue;
      sid = parsedSid;
    }
    entries.set(pid, {
      pid,
      ppid,
      pgid,
      ...(sid !== undefined ? { sid } : {}),
    });
  }
  return [...entries.values()];
}

function defaultPsRunner(
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return execFileAsyncHidden("ps", args, {
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  }).then(({ stdout }) => stdout);
}

/**
 * Run a one-shot process-table scan. Never throws: failure, timeout or empty
 * output all resolve to `{ entries: [], psFailed: true }`.
 */
export async function readProcessTable(
  options: ProcessTableReadOptions = {},
): Promise<ProcessTableResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return { entries: [], psFailed: false };
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROCESS_TABLE_TIMEOUT_MS;
  const columns =
    platform === "darwin"
      ? ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "sess="]
      : ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "sid="];
  const runPs = options.runPs ?? defaultPsRunner;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stdout = await Promise.race([
      runPs(columns, timeoutMs),
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("process table scan timed out"));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    const entries = parseProcessTable(stdout, {
      excludePid: options.excludePid,
    });
    return { entries, psFailed: entries.length === 0 };
  } catch {
    return { entries: [], psFailed: true };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function linuxTokenFromStat(stat: string): string | undefined {
  const parsed = parseProcStat(stat);
  if (!parsed || parsed.state === "Z") return undefined;
  return `proc:${parsed.startToken}`;
}

function lstartTokenFromOutput(output: string): string | undefined {
  const text = output.replace(/\s+/g, " ").trim();
  return text.length > 0 ? `ps:${text}` : undefined;
}

/** Read a process start token synchronously (used right after worker spawn). */
export function readProcessStartTokenSync(
  pid: number,
  options: { platform?: NodeJS.Platform } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  if (!isUsablePid(pid) || platform === "win32") return undefined;
  if (platform === "linux") {
    try {
      return linuxTokenFromStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return undefined;
    }
  }
  try {
    const result = spawnSyncHidden(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      {
        encoding: "utf8",
        timeout: DEFAULT_START_TOKEN_TIMEOUT_MS,
        killSignal: "SIGKILL",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      },
    );
    if (result.error || result.status !== 0) return undefined;
    return lstartTokenFromOutput(String(result.stdout ?? ""));
  } catch {
    return undefined;
  }
}

/** Read a process start token; returns undefined when the process is gone. */
export async function readProcessStartToken(
  pid: number,
  options: { platform?: NodeJS.Platform } = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  if (!isUsablePid(pid) || platform === "win32") return undefined;
  if (platform === "linux") {
    try {
      return linuxTokenFromStat(
        await fs.promises.readFile(`/proc/${pid}/stat`, "utf8"),
      );
    } catch {
      return undefined;
    }
  }
  try {
    const { stdout } = await execFileAsyncHidden(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      {
        timeout: DEFAULT_START_TOKEN_TIMEOUT_MS,
        killSignal: "SIGKILL",
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      },
    );
    return lstartTokenFromOutput(stdout);
  } catch {
    return undefined;
  }
}

/** Is a pid alive (ESRCH means gone; EPERM still alive)? */
export function isPidAlive(pid: number): boolean {
  if (!isUsablePid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Build the production process-table/start-token/signal operations with optional
 * test overrides. Each override replaces a single seam; the rest stay real.
 */
export function createProcessTreeOperations(
  overrides: Partial<ProcessTreeOperations> = {},
): ProcessTreeOperations {
  const platform = overrides.platform ?? process.platform;
  return {
    platform,
    listProcesses:
      overrides.listProcesses ??
      (() => readProcessTable({ platform })),
    readStartToken:
      overrides.readStartToken ??
      ((pid: number) => readProcessStartToken(pid, { platform })),
    kill:
      overrides.kill ??
      ((pid: number, signal: NodeJS.Signals) => {
        process.kill(pid, signal);
      }),
    killGroup:
      overrides.killGroup ??
      ((pgid: number, signal: NodeJS.Signals) => {
        process.kill(-pgid, signal);
      }),
    isPidAlive:
      overrides.isPidAlive ??
      ((pid: number) => isPidAlive(pid)),
  };
}

/**
 * Collect a worker's tree from one process-table snapshot: the root, every
 * member of its process group, and every recursive ppid descendant (including
 * descendants of same-group members). Unrelated pid-1 reparented processes are
 * never included because the walk starts at the worker/group roots.
 */
export function collectProcessTreeEntries(
  rootPid: number,
  table: readonly ProcessTableEntry[],
  options: { pgid?: number; excludePid?: number } = {},
): ProcessTableEntry[] {
  const excludePid = options.excludePid ?? process.pid;
  const pgid = options.pgid ?? rootPid;
  if (!isUsablePid(rootPid) || rootPid === excludePid) return [];
  const byPid = new Map<number, ProcessTableEntry>();
  const childrenByPpid = new Map<number, ProcessTableEntry[]>();
  for (const entry of table) {
    if (isExcludedPid(entry.pid, excludePid)) continue;
    byPid.set(entry.pid, entry);
    const siblings = childrenByPpid.get(entry.ppid);
    if (siblings) siblings.push(entry);
    else childrenByPpid.set(entry.ppid, [entry]);
  }
  const selected = new Map<number, ProcessTableEntry>();
  const queue: ProcessTableEntry[] = [];
  const add = (entry: ProcessTableEntry): void => {
    if (isExcludedPid(entry.pid, excludePid) || selected.has(entry.pid)) {
      return;
    }
    selected.set(entry.pid, entry);
    queue.push(entry);
  };
  const root = byPid.get(rootPid);
  if (root) add(root);
  for (const entry of table) {
    if (entry.pgid === pgid) add(entry);
  }
  // Walk descendants from the root pid and from every same-group member. The
  // root id itself is enough even when the root entry is absent from the table.
  const descendantSeeds = [rootPid, ...selected.keys()];
  for (const seed of descendantSeeds) {
    for (const child of childrenByPpid.get(seed) ?? []) add(child);
  }
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    for (const child of childrenByPpid.get(current.pid) ?? []) add(child);
  }
  return [...selected.values()];
}

export function createProcessTreeSnapshot(
  rootPid: number,
  leaderToken?: string,
  options: { excludePid?: number } = {},
): ProcessTreeSnapshot {
  const excludePid = options.excludePid ?? process.pid;
  const members = new Map<number, string | undefined>();
  if (isUsablePid(rootPid) && rootPid !== excludePid) {
    members.set(rootPid, leaderToken);
  }
  return {
    rootPid,
    pgid: rootPid,
    leaderToken,
    members,
    leaderTokenMismatch: false,
    lastScanFailed: false,
  };
}

/**
 * Refresh a snapshot from `ps`. Existing member tokens are never overwritten:
 * a later scan finding a different process under the same pid must fail token
 * validation instead of refreshing its identity. A reused leader pid likewise
 * stops the scan from adopting the new process group's members.
 */
export async function captureProcessTreeSnapshot(
  snapshot: ProcessTreeSnapshot,
  ops: ProcessTreeOperations,
  options: CaptureProcessTreeOptions = {},
): Promise<ProcessTreeSnapshot> {
  const excludePid = options.excludePid ?? process.pid;
  const next: ProcessTreeSnapshot = {
    ...snapshot,
    members: new Map(snapshot.members),
    leaderTokenMismatch: snapshot.leaderTokenMismatch ?? false,
    lastScanFailed: false,
  };
  if (ops.platform === "win32") return next;
  if (!isUsablePid(snapshot.rootPid) || snapshot.rootPid === excludePid) {
    return next;
  }
  const tableResult = await ops.listProcesses();
  if (tableResult.psFailed) {
    next.lastScanFailed = true;
    return next;
  }
  const table = tableResult.entries.filter(
    (entry) => !isExcludedPid(entry.pid, excludePid),
  );
  const rootInTable = table.some((entry) => entry.pid === snapshot.rootPid);
  if (snapshot.leaderToken !== undefined) {
    const currentLeaderToken = await ops.readStartToken(snapshot.rootPid);
    if (
      currentLeaderToken !== undefined &&
      currentLeaderToken !== snapshot.leaderToken
    ) {
      next.leaderTokenMismatch = true;
      return next;
    }
    if (currentLeaderToken === undefined && rootInTable) {
      // The table still lists the pid but its token cannot be verified. Treat
      // it like a reused pid: never adopt or signal that process.
      next.leaderTokenMismatch = true;
      return next;
    }
  } else {
    const currentLeaderToken = await ops.readStartToken(snapshot.rootPid);
    if (currentLeaderToken !== undefined) {
      next.leaderToken = currentLeaderToken;
      if (next.members.get(snapshot.rootPid) === undefined) {
        next.members.set(snapshot.rootPid, currentLeaderToken);
      }
    }
  }
  const mode = options.mode ?? "full";
  const selected =
    mode === "group"
      ? table.filter((entry) => entry.pgid === snapshot.pgid)
      : collectProcessTreeEntries(snapshot.rootPid, table, {
          pgid: snapshot.pgid,
          excludePid,
        });
  for (const entry of selected) {
    if (next.members.has(entry.pid)) continue;
    const token = await ops.readStartToken(entry.pid);
    next.members.set(entry.pid, token);
  }
  if (
    snapshot.leaderToken !== undefined &&
    !next.members.has(snapshot.rootPid)
  ) {
    next.members.set(snapshot.rootPid, snapshot.leaderToken);
  }
  return next;
}

/**
 * Send `signal` to the snapshot's process group and individually to every
 * tracked pid whose start token still matches. Never throws; failed signals are
 * treated as "already gone".
 */
export async function signalProcessTreeSnapshot(
  snapshot: ProcessTreeSnapshot,
  signal: NodeJS.Signals,
  ops: ProcessTreeOperations,
  options: SignalProcessTreeOptions = {},
): Promise<SignalProcessTreeResult> {
  const excludePid = options.excludePid ?? process.pid;
  const result: SignalProcessTreeResult = {
    groupSignaled: false,
    signaledPids: [],
    skippedPids: [],
    leaderTokenMismatch: false,
    psFailed: snapshot.lastScanFailed ?? false,
  };
  if (ops.platform === "win32") return result;
  if (!isUsablePid(snapshot.rootPid)) return result;
  const leaderPid = snapshot.rootPid;
  const recordedLeaderToken =
    snapshot.leaderToken ?? snapshot.members.get(leaderPid);
  let currentLeaderToken: string | undefined;
  if (recordedLeaderToken !== undefined) {
    currentLeaderToken = await ops.readStartToken(leaderPid);
    if (
      currentLeaderToken !== undefined &&
      currentLeaderToken !== recordedLeaderToken
    ) {
      result.leaderTokenMismatch = true;
    }
  }
  const leaderReused = result.leaderTokenMismatch;
  const groupAllowed =
    options.group !== false &&
    !leaderReused &&
    snapshot.pgid > 1 &&
    snapshot.pgid !== excludePid &&
    (recordedLeaderToken === undefined ||
      currentLeaderToken === recordedLeaderToken);
  if (groupAllowed) {
    try {
      ops.killGroup(snapshot.pgid, signal);
      result.groupSignaled = true;
    } catch {
      // Already gone / EPERM.
    }
  }
  const onlyPids =
    options.onlyPids !== undefined
      ? new Set<number>(options.onlyPids)
      : undefined;
  for (const [pid, recordedToken] of snapshot.members) {
    if (onlyPids && !onlyPids.has(pid)) continue;
    if (isExcludedPid(pid, excludePid)) {
      result.skippedPids.push(pid);
      continue;
    }
    if (pid === leaderPid) {
      if (leaderReused) {
        result.skippedPids.push(pid);
        continue;
      }
      if (
        recordedLeaderToken !== undefined &&
        currentLeaderToken !== recordedLeaderToken
      ) {
        // Leader is gone (ESRCH) or unverified; its group is handled through
        // recorded/scanned members individually instead.
        result.skippedPids.push(pid);
        continue;
      }
      if (result.groupSignaled) continue;
      try {
        ops.kill(pid, signal);
        result.signaledPids.push(pid);
      } catch {
        // Already gone.
      }
      continue;
    }
    if (recordedToken !== undefined) {
      const currentToken = await ops.readStartToken(pid);
      if (currentToken !== recordedToken) {
        result.skippedPids.push(pid);
        continue;
      }
    } else if (!ops.isPidAlive(pid)) {
      result.skippedPids.push(pid);
      continue;
    }
    try {
      ops.kill(pid, signal);
      result.signaledPids.push(pid);
    } catch {
      // Already gone.
    }
  }
  return result;
}

/** Is any tracked member (by start token) still alive? */
export async function isTrackedProcessTreeAlive(
  snapshot: ProcessTreeSnapshot,
  ops: ProcessTreeOperations,
  options: { excludePid?: number } = {},
): Promise<boolean> {
  if (ops.platform === "win32") return false;
  const excludePid = options.excludePid ?? process.pid;
  for (const [pid, token] of snapshot.members) {
    if (isExcludedPid(pid, excludePid)) continue;
    if (token !== undefined) {
      const current = await ops.readStartToken(pid);
      if (current === token) return true;
    } else if (ops.isPidAlive(pid)) {
      return true;
    }
  }
  return false;
}
