/**
 * Runtime environment facts (working directory, git repository, worktree,
 * extra directories, platform, shell, OS) announced as a persisted meta
 * attachment instead of a system-prompt section.
 *
 * The attachment payload carries the complete snapshot the model last read, so
 * the next turn can reconstruct state by scanning the newest environment
 * attachment. Compaction, rewind or a process restart simply leave no snapshot
 * in history, which degrades to announcing the full block. Carrying the whole
 * snapshot (rather than only the delta) on every message is what lets chains
 * of updates stay tiny: message n+1 is diffed against message n's snapshot.
 *
 * When a snapshot is found the announcement is a delta, the way Claude Code's
 * "# Environment update" block works: only the fields that moved, each with its
 * previous value, so an update costs a handful of tokens instead of re-sending
 * the whole block.
 */
import * as os from "node:os";
import { getShellInfoLine, getUnameSR } from "../prompts/index.js";
import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type {
  AttachmentDraft,
  Message,
} from "../types/messaging.js";
import { isAttachmentBlock } from "./attachmentBlocks.js";
import { isGitRepository } from "./gitUtils.js";
import type { WorktreeSession } from "./worktreeSession.js";

export const ENVIRONMENT_FULL_HEADING = "# Environment";
export const ENVIRONMENT_UPDATE_HEADING = "# Environment update";

export const WORKTREE_NOTE =
  "This is a git worktree — an isolated copy of the repository. Run all commands from this directory. Do NOT `cd` to the original repository root.";

export const NOT_WORKTREE_NOTE =
  "The primary working directory is no longer a git worktree.";

/** The facts the snapshot is rendered from, read fresh on every turn. */
export interface EnvironmentContextOptions {
  /** The moving cwd (getCurrentWorkdir): cd and worktree moves change it. */
  workdir?: string;
  /** The session's opening directory -- the Primary working directory line. */
  originalWorkdir?: string;
  worktreeSession?: WorktreeSession | null;
  additionalWorkingDirectories?: string[];
}

/**
 * The complete environment as of one turn. This is also the attachment
 * payload snapshot; field order must stay fixed.
 */
export interface EnvironmentContextSnapshot {
  workingDirectory: string;
  isGitRepo: boolean;
  isWorktree: boolean;
  additionalWorkingDirectories: string[];
  platform: string;
  shell: string;
  osVersion: string;
}

export interface EnvironmentFieldChange<T> {
  from: T;
  to: T;
}

export interface EnvironmentContextChanges {
  workingDirectory?: EnvironmentFieldChange<string>;
  isGitRepo?: EnvironmentFieldChange<boolean>;
  isWorktree?: EnvironmentFieldChange<boolean>;
  additionalWorkingDirectoriesAdded: string[];
  additionalWorkingDirectoriesRemoved: string[];
  platform?: EnvironmentFieldChange<string>;
  shell?: EnvironmentFieldChange<string>;
  osVersion?: EnvironmentFieldChange<string>;
}

export interface EnvironmentContextPayload {
  snapshot: EnvironmentContextSnapshot;
  changes?: EnvironmentContextChanges;
}

export type EnvironmentAttachmentDraft = AttachmentDraft<
  "environment",
  EnvironmentContextPayload
>;

/** Render a boolean fact the way the environment block always has. */
function yesNo(value: boolean): "Yes" | "No" {
  return value ? "Yes" : "No";
}

/** The shell value without its Shell: label, so deltas can add (was ...). */
function readShellValue(workdir: string): string {
  const line = getShellInfoLine(workdir);
  const label = "Shell: ";
  return line.startsWith(label) ? line.slice(label.length) : line;
}

/**
 * Read the current environment, or null when there is no working directory.
 */
export function readEnvironmentSnapshot(
  options: EnvironmentContextOptions,
): EnvironmentContextSnapshot | null {
  if (!options.workdir) return null;

  const workingDirectory = options.originalWorkdir ?? options.workdir;
  return {
    workingDirectory,
    isGitRepo: isGitRepository(options.workdir) === "Yes",
    isWorktree: options.worktreeSession != null,
    additionalWorkingDirectories: [
      ...(options.additionalWorkingDirectories ?? []),
    ],
    platform: os.platform(),
    shell: readShellValue(workingDirectory),
    osVersion: getUnameSR(),
  };
}

/** The full block: every fact, headed # Environment. */
export function renderEnvironmentBlock(
  snapshot: EnvironmentContextSnapshot,
): string {
  const envItems: Array<string | string[] | null> = [
    "Primary working directory: " + snapshot.workingDirectory,
    snapshot.isWorktree ? WORKTREE_NOTE : null,
    "Is a git repository: " + yesNo(snapshot.isGitRepo),
    snapshot.additionalWorkingDirectories.length > 0
      ? "Additional working directories:"
      : null,
    snapshot.additionalWorkingDirectories.length > 0
      ? snapshot.additionalWorkingDirectories
      : null,
    "Platform: " + snapshot.platform,
    "Shell: " + snapshot.shell,
    "OS Version: " + snapshot.osVersion,
  ].filter((item): item is string | string[] => item !== null);

  return [
    ENVIRONMENT_FULL_HEADING,
    "You have been invoked in the following environment: ",
    ...envItems.flatMap((item) =>
      Array.isArray(item)
        ? item.map((subItem) => "  - " + subItem)
        : [" - " + item],
    ),
  ].join("\n");
}

function sameDirectorySet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size !== right.size) return false;
  for (const dir of left) {
    if (!right.has(dir)) return false;
  }
  return true;
}

/** Whether two snapshots say the same thing (directory order is ignored). */
export function sameEnvironmentSnapshot(
  a: EnvironmentContextSnapshot,
  b: EnvironmentContextSnapshot,
): boolean {
  return (
    a.workingDirectory === b.workingDirectory &&
    a.isGitRepo === b.isGitRepo &&
    a.isWorktree === b.isWorktree &&
    sameDirectorySet(
      a.additionalWorkingDirectories,
      b.additionalWorkingDirectories,
    ) &&
    a.platform === b.platform &&
    a.shell === b.shell &&
    a.osVersion === b.osVersion
  );
}

/** Compute the structured delta between two snapshots. */
export function computeEnvironmentChanges(
  previous: EnvironmentContextSnapshot,
  current: EnvironmentContextSnapshot,
): EnvironmentContextChanges {
  const previousDirs = new Set(previous.additionalWorkingDirectories);
  const currentDirs = new Set(current.additionalWorkingDirectories);
  const additionalWorkingDirectoriesAdded = [
    ...new Set(
      current.additionalWorkingDirectories.filter(
        (dir) => !previousDirs.has(dir),
      ),
    ),
  ];
  const additionalWorkingDirectoriesRemoved = [
    ...new Set(
      previous.additionalWorkingDirectories.filter(
        (dir) => !currentDirs.has(dir),
      ),
    ),
  ];

  const changes: EnvironmentContextChanges = {
    additionalWorkingDirectoriesAdded,
    additionalWorkingDirectoriesRemoved,
  };
  if (current.workingDirectory !== previous.workingDirectory) {
    changes.workingDirectory = {
      from: previous.workingDirectory,
      to: current.workingDirectory,
    };
  }
  if (current.isWorktree !== previous.isWorktree) {
    changes.isWorktree = {
      from: previous.isWorktree,
      to: current.isWorktree,
    };
  }
  if (current.isGitRepo !== previous.isGitRepo) {
    changes.isGitRepo = {
      from: previous.isGitRepo,
      to: current.isGitRepo,
    };
  }
  if (current.platform !== previous.platform) {
    changes.platform = { from: previous.platform, to: current.platform };
  }
  if (current.shell !== previous.shell) {
    changes.shell = { from: previous.shell, to: current.shell };
  }
  if (current.osVersion !== previous.osVersion) {
    changes.osVersion = { from: previous.osVersion, to: current.osVersion };
  }
  return changes;
}

export function hasEnvironmentChanges(
  changes: EnvironmentContextChanges,
): boolean {
  return (
    changes.workingDirectory !== undefined ||
    changes.isWorktree !== undefined ||
    changes.isGitRepo !== undefined ||
    changes.additionalWorkingDirectoriesAdded.length > 0 ||
    changes.additionalWorkingDirectoriesRemoved.length > 0 ||
    changes.platform !== undefined ||
    changes.shell !== undefined ||
    changes.osVersion !== undefined
  );
}

/** Render structured changes into the delta lines. */
export function renderEnvironmentChanges(
  changes: EnvironmentContextChanges,
): string[] {
  const lines: string[] = [];

  if (changes.workingDirectory) {
    lines.push(
      "Primary working directory: " +
        changes.workingDirectory.to +
        " (was " +
        changes.workingDirectory.from +
        ")",
    );
  }

  if (changes.isWorktree) {
    lines.push(changes.isWorktree.to ? WORKTREE_NOTE : NOT_WORKTREE_NOTE);
  }

  if (changes.isGitRepo) {
    lines.push(
      "Is a git repository: " +
        yesNo(changes.isGitRepo.to) +
        " (was " +
        yesNo(changes.isGitRepo.from) +
        ")",
    );
  }

  if (changes.additionalWorkingDirectoriesAdded.length > 0) {
    lines.push(
      "Additional working directories added:",
      ...changes.additionalWorkingDirectoriesAdded.map((dir) => "  - " + dir),
    );
  }
  if (changes.additionalWorkingDirectoriesRemoved.length > 0) {
    lines.push(
      "Additional working directories removed:",
      ...changes.additionalWorkingDirectoriesRemoved.map(
        (dir) => "  - " + dir,
      ),
    );
  }

  if (changes.platform) {
    lines.push(
      "Platform: " +
        changes.platform.to +
        " (was " +
        changes.platform.from +
        ")",
    );
  }
  if (changes.shell) {
    lines.push(
      "Shell: " + changes.shell.to + " (was " + changes.shell.from + ")",
    );
  }
  if (changes.osVersion) {
    lines.push(
      "OS Version: " +
        changes.osVersion.to +
        " (was " +
        changes.osVersion.from +
        ")",
    );
  }

  return lines;
}

export function renderEnvironmentUpdate(
  previous: EnvironmentContextSnapshot,
  current: EnvironmentContextSnapshot,
): string[] {
  return renderEnvironmentChanges(
    computeEnvironmentChanges(previous, current),
  );
}

function parseSnapshot(value: unknown): EnvironmentContextSnapshot | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const {
    workingDirectory,
    isGitRepo,
    isWorktree,
    additionalWorkingDirectories,
    platform,
    shell,
    osVersion,
  } = value as Record<string, unknown>;

  if (
    typeof workingDirectory !== "string" ||
    typeof isGitRepo !== "boolean" ||
    typeof isWorktree !== "boolean" ||
    !Array.isArray(additionalWorkingDirectories) ||
    additionalWorkingDirectories.some((dir) => typeof dir !== "string") ||
    typeof platform !== "string" ||
    typeof shell !== "string" ||
    typeof osVersion !== "string"
  ) {
    return null;
  }

  return {
    workingDirectory,
    isGitRepo,
    isWorktree,
    additionalWorkingDirectories: [...(additionalWorkingDirectories as string[])],
    platform,
    shell,
    osVersion,
  };
}

function parseFieldChange<T>(
  value: unknown,
  guard: (input: unknown) => input is T,
): EnvironmentFieldChange<T> | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as { from?: unknown; to?: unknown };
  if (!guard(candidate.from) || !guard(candidate.to)) return null;
  return { from: candidate.from, to: candidate.to };
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}
function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseChanges(value: unknown): EnvironmentContextChanges | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (
    !isStringArray(candidate.additionalWorkingDirectoriesAdded) ||
    !isStringArray(candidate.additionalWorkingDirectoriesRemoved)
  ) {
    return null;
  }
  const workingDirectory = parseFieldChange(
    candidate.workingDirectory,
    isString,
  );
  const isGitRepo = parseFieldChange(candidate.isGitRepo, isBoolean);
  const isWorktree = parseFieldChange(candidate.isWorktree, isBoolean);
  const platform = parseFieldChange(candidate.platform, isString);
  const shell = parseFieldChange(candidate.shell, isString);
  const osVersion = parseFieldChange(candidate.osVersion, isString);
  if (
    workingDirectory === null ||
    isGitRepo === null ||
    isWorktree === null ||
    platform === null ||
    shell === null ||
    osVersion === null
  ) {
    return null;
  }
  return {
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(isGitRepo ? { isGitRepo } : {}),
    ...(isWorktree ? { isWorktree } : {}),
    additionalWorkingDirectoriesAdded: [
      ...candidate.additionalWorkingDirectoriesAdded,
    ],
    additionalWorkingDirectoriesRemoved: [
      ...candidate.additionalWorkingDirectoriesRemoved,
    ],
    ...(platform ? { platform } : {}),
    ...(shell ? { shell } : {}),
    ...(osVersion ? { osVersion } : {}),
  };
}

function parsePayload(value: unknown): EnvironmentContextPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const snapshot = parseSnapshot(candidate.snapshot);
  if (!snapshot) return null;
  if (candidate.changes === undefined) return { snapshot };
  const changes = parseChanges(candidate.changes);
  if (!changes) return { snapshot };
  return { snapshot, changes };
}

/** Renderer fallback for a stored environment attachment. */
export function renderEnvironmentPayload(payload: unknown): string | null {
  const parsed = parsePayload(payload);
  if (!parsed) return null;
  if (parsed.changes) {
    return wrapInSystemReminder(
      [ENVIRONMENT_UPDATE_HEADING, ...renderEnvironmentChanges(parsed.changes)].join(
        "\n",
      ),
    );
  }
  return wrapInSystemReminder(renderEnvironmentBlock(parsed.snapshot));
}

/**
 * Reconstruct the newest snapshot the model has read, or null when the history
 * holds none (or the newest payload is unreadable).
 */
export function collectEnvironmentContextState(
  messages: Message[],
): EnvironmentContextSnapshot | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.isMeta !== true) continue;
    for (let blockIndex = message.blocks.length - 1; blockIndex >= 0; blockIndex--) {
      const block = message.blocks[blockIndex];
      if (!isAttachmentBlock(block, "environment")) continue;
      const payload = block.payload as { snapshot?: unknown } | null;
      if (!payload || typeof payload !== "object") return null;
      return parseSnapshot(payload.snapshot);
    }
  }

  return null;
}

/**
 * The next environment announcement for this turn, or null when the model
 * already holds the current snapshot.
 */
export function buildEnvironmentContextAnnouncement(
  previous: EnvironmentContextSnapshot | null,
  options: EnvironmentContextOptions,
): EnvironmentAttachmentDraft | null {
  const current = readEnvironmentSnapshot(options);
  if (current === null) return null;

  if (previous === null) {
    const payload: EnvironmentContextPayload = { snapshot: current };
    return {
      kind: "environment",
      payload,
      rendered: wrapInSystemReminder(renderEnvironmentBlock(current)),
    };
  }

  if (sameEnvironmentSnapshot(previous, current)) return null;

  const changes = computeEnvironmentChanges(previous, current);
  if (!hasEnvironmentChanges(changes)) return null;

  const payload: EnvironmentContextPayload = { snapshot: current, changes };
  return {
    kind: "environment",
    payload,
    rendered: wrapInSystemReminder(
      [ENVIRONMENT_UPDATE_HEADING, ...renderEnvironmentChanges(changes)].join(
        "\n",
      ),
    ),
  };
}
