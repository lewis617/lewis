/**
 * External file-change detection for the main agent loop (aligned with Claude
 * Code's changed_files attachment -> edited_text_file).
 */
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type { AttachmentDraft } from "../types/messaging.js";
import type { ReadFileState } from "../tools/types.js";

/** Max number of changed files reported in a single reminder. */
export const CHANGED_FILES_MAX_FILES = 10;
/** Max bytes of the changed-lines snippet rendered for a single file. */
export const CHANGED_FILES_SNIPPET_MAX_BYTES = 2048;
/** Max bytes of the whole reminder (all reported files combined). */
export const CHANGED_FILES_TOTAL_MAX_BYTES = 8192;

export interface EditedTextFileEntry {
  path: string;
  snippet: string;
  status: "modified";
}

export interface EditedTextFilePayload {
  files: EditedTextFileEntry[];
}

export type EditedTextFileDraft = AttachmentDraft<
  "edited_text_file",
  EditedTextFilePayload
>;

const REMINDER_INTRO =
  "The following files were modified on disk since you last read them — by another process such as a background agent, an external editor, or another session. Your earlier read of these files is out of date; re-read a file before editing it if the changed lines below are not enough.";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf-8");
}

export function buildChangedSnippet(
  oldContent: string,
  newContent: string,
  maxBytes: number = CHANGED_FILES_SNIPPET_MAX_BYTES,
): string {
  const oldLines = oldContent.replace(/\r\n/g, "\n").split("\n");
  const newLines = newContent.replace(/\r\n/g, "\n").split("\n");

  const shared = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < shared && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = shared - prefix;
  while (
    suffix < maxSuffix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const changedOld = oldLines.slice(prefix, oldLines.length - suffix);
  const changedNew = newLines.slice(prefix, newLines.length - suffix);
  if (changedOld.length === 0 && changedNew.length === 0) return "";

  if (changedNew.length === 0) {
    const plural = changedOld.length === 1 ? "line" : "lines";
    return "(" + changedOld.length + " " + plural + " removed at line " + (prefix + 1) + ")";
  }

  const rendered: string[] = [];
  let used = 0;
  let truncated = 0;
  for (let i = 0; i < changedNew.length; i++) {
    const line =
      String(prefix + i + 1).padStart(4, " ") + " | " + changedNew[i];
    const cost = byteLength(line) + 1;
    if (used + cost > maxBytes) {
      truncated = changedNew.length - i;
      break;
    }
    rendered.push(line);
    used += cost;
  }

  let snippet = rendered.join("\n");
  if (truncated > 0) {
    snippet += "\n... [" + truncated + " lines truncated] ...";
  }
  return snippet;
}

function parsePayload(value: unknown): EditedTextFilePayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as { files?: unknown };
  if (!Array.isArray(candidate.files)) return null;
  const files: EditedTextFileEntry[] = [];
  for (const entry of candidate.files) {
    if (typeof entry !== "object" || entry === null) return null;
    const file = entry as { path?: unknown; snippet?: unknown; status?: unknown };
    if (
      typeof file.path !== "string" ||
      typeof file.snippet !== "string" ||
      file.status !== "modified"
    ) {
      return null;
    }
    files.push({ path: file.path, snippet: file.snippet, status: "modified" });
  }
  return { files };
}

function renderBody(files: readonly EditedTextFileEntry[]): string {
  const blocks = files.map((file) => file.path + "\n" + file.snippet);
  return [REMINDER_INTRO, "", blocks.join("\n\n")].join("\n");
}

/** Renderer fallback for a stored edited_text_file attachment. */
export function renderEditedTextFilePayload(payload: unknown): string | null {
  const parsed = parsePayload(payload);
  if (!parsed || parsed.files.length === 0) return null;
  return wrapInSystemReminder(renderBody(parsed.files));
}

/**
 * Detect files that changed on disk since they were read and return an
 * attachment draft, or null when nothing changed. Refreshes the read state for
 * every detected change.
 */
export async function getChangedFilesReminder(
  readFileState: ReadFileState | undefined,
): Promise<EditedTextFileDraft | null> {
  if (!readFileState || readFileState.size === 0) return null;

  const files: EditedTextFileEntry[] = [];
  let totalBytes = 0;

  for (const [filePath, state] of readFileState) {
    if (files.length >= CHANGED_FILES_MAX_FILES) break;
    if (state.offset !== undefined || state.limit !== undefined) continue;

    let mtimeMs: number;
    let newContent: string;
    try {
      const stats = await stat(filePath);
      mtimeMs = stats.mtime.getTime();
      if (mtimeMs <= state.mtime) continue;
      newContent = await readFile(filePath, "utf-8");
    } catch {
      continue;
    }

    const refresh = () => {
      readFileState.set(filePath, {
        mtime: mtimeMs,
        hash: sha256(newContent),
        source: "changed",
        content: newContent,
        offset: undefined,
        limit: undefined,
      });
    };

    const oldContent = state.content;
    if (oldContent === undefined || oldContent === newContent) {
      refresh();
      continue;
    }

    const snippet = buildChangedSnippet(oldContent, newContent);
    if (!snippet) {
      refresh();
      continue;
    }

    const blockBytes = byteLength(filePath + "\n" + snippet);
    if (totalBytes + blockBytes > CHANGED_FILES_TOTAL_MAX_BYTES) {
      break;
    }

    refresh();
    files.push({ path: filePath, snippet, status: "modified" });
    totalBytes += blockBytes;
  }

  if (files.length === 0) return null;

  return {
    kind: "edited_text_file",
    payload: { files },
    rendered: wrapInSystemReminder(renderBody(files)),
  };
}
