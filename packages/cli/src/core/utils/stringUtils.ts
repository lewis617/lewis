/**
 * Remove code block wrappers
 * @param content Content that may contain code block wrappers
 * @returns Content after removing wrappers
 */
export function removeCodeBlockWrappers(content: string): string {
  // Remove code block wrappers from beginning and end
  // Supports the following formats:
  // ```language
  // code content
  // ```
  //
  // ```
  // code content
  // ```

  const lines = content.split("\n");
  let startIndex = 0;
  let endIndex = lines.length - 1;

  // Check if there is a code block marker at the beginning
  if (lines[startIndex]?.trim().startsWith("```")) {
    startIndex = 1;
  }

  // Check if there is a code block marker at the end
  if (lines[endIndex]?.trim() === "```") {
    endIndex = endIndex - 1;
  }

  // If no complete code block wrapper is found, return original content
  if (startIndex === 0 && endIndex === lines.length - 1) {
    return content;
  }

  // Return content after removing wrappers
  return lines.slice(startIndex, endIndex + 1).join("\n");
}

/**
 * Parse custom headers from a string (typically from environment variables)
 * Format: Key: Value, separated by newlines
 * @param headersString String containing headers
 * @returns Record of headers
 */
export function parseCustomHeaders(
  headersString: string,
): Record<string, string> {
  if (!headersString || typeof headersString !== "string") {
    return {};
  }

  const headers: Record<string, string> = {};
  const lines = headersString.split(/\r?\n/);

  for (const line of lines) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;

    const colonIndex = trimmedLine.indexOf(":");
    if (colonIndex === -1) continue;

    const key = trimmedLine.slice(0, colonIndex).trim();
    const value = trimmedLine.slice(colonIndex + 1).trim();

    if (key) {
      headers[key] = value;
    }
  }

  return headers;
}

/**
 * Function to remove ANSI color codes
 * @param text Text containing ANSI color codes
 * @returns Plain text with color codes removed
 */
export const stripAnsiColors = (text: string): string => {
  // Create the escape character dynamically to avoid control character detection
  const escapeChar = String.fromCharCode(27); // ESC character
  const ansiEscapeRegex = new RegExp(`${escapeChar}\\[[0-9;]*[a-zA-Z]`, "g");
  return text.replace(ansiEscapeRegex, "");
};

/**
 * Format a line number prefix in cat -n style (padStart(6) + tab)
 * @param lineNumber The line number
 * @returns Formatted line number prefix
 */
export function formatLineNumberPrefix(lineNumber: number): string {
  return `${lineNumber.toString().padStart(6)}\t`;
}

/**
 * Attempt to recover truncated JSON (e.g., missing closing braces due to max tokens).
 * Tracks brace depth and only recovers if there are unclosed `{` braces.
 * Will NOT recover if there are unclosed `[` brackets (can't guess the content).
 * @param jsonStr Potentially truncated JSON string
 * @returns Recovered JSON string, or the original if unrecoverable
 */
export function recoverTruncatedJson(jsonStr: string): string {
  let braceDepth = 0;
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;

  for (const ch of jsonStr) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === "{") braceDepth++;
      if (ch === "}") braceDepth--;
      if (ch === "[") bracketDepth++;
      if (ch === "]") bracketDepth--;
    }
  }

  // Build recovery suffix
  let suffix = "";
  if (inString) suffix += '"'; // Close unclosed string
  if (braceDepth > 0 && bracketDepth === 0) {
    suffix += "}".repeat(braceDepth);
  }
  return suffix ? jsonStr + suffix : jsonStr;
}

/**
 * Efficiently get the last N lines of a string without splitting the whole string.
 */
export function getLastLines(text: string, count: number): string {
  if (!text || count <= 0) return "";
  let pos = text.length;
  let found = 0;
  while (pos > 0 && found < count) {
    const nextNewline = text.lastIndexOf("\n", pos - 1);
    if (nextNewline === -1) {
      pos = 0;
      break;
    } else {
      pos = nextNewline;
      found++;
    }
  }
  return text.substring(pos === 0 && found < count ? 0 : pos + 1);
}

/**
 * Ceilings for a task-output tail rendered into a terminal panel. They follow
 * Claude Code's `/tasks` shell detail (`SHELL_DETAIL_TAIL_BYTES = 8192`, last
 * 10 lines in a fixed-height box, no pager): cutting on byte size as well as on
 * line count is what stops one giant line, a `\r` progress bar or a wall of
 * ANSI escapes from making the panel taller than the terminal.
 */
export const TASK_OUTPUT_TAIL_BYTES = 8 * 1024;
export const TASK_OUTPUT_TAIL_LINES = 10;

/** Options for {@link tailForDisplay}. */
export interface TailForDisplayOptions {
  /** How many trailing lines to keep (default {@link TASK_OUTPUT_TAIL_LINES}). */
  maxLines?: number;
  /** How many trailing bytes to read (default {@link TASK_OUTPUT_TAIL_BYTES}). */
  maxBytes?: number;
  /** Display columns one line may occupy; wider lines are cut from the left
   *  and prefixed with "…". Omitted or 0 means no width cap. */
  maxColumns?: number;
}

/** Result of {@link tailForDisplay}. */
export interface TailForDisplayResult {
  /** Kept lines: ANSI-stripped, `\r`-resolved and width-capped. */
  lines: string[];
  /** {@link lines} joined with "\n". */
  text: string;
  /** UTF-8 byte length of the full input, for the "of 12.3KB" notice. */
  sourceBytes: number;
  /** True when bytes, lines or width dropped part of the input. */
  truncated: boolean;
}

/** Human-readable byte size ("512B" / "2.0KB" / "1.5MB"). */
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** A full-width / CJK / emoji code point occupies two terminal cells. */
function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Combining marks and zero-width controls take no cell of their own. */
function isZeroWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff
  );
}

/** Display columns a string occupies: wide (CJK/emoji) = 2, combining = 0. */
export function displayWidthOf(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isZeroWidthCodePoint(cp)) continue;
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

/**
 * Cut a line down to `maxWidth` display columns, keeping its tail (the part a
 * log reader cares about) behind a leading "…".
 */
export function clipLineFromLeft(
  line: string,
  maxWidth: number,
): { line: string; clipped: boolean } {
  if (maxWidth <= 0) return { line: "", clipped: line.length > 0 };
  if (displayWidthOf(line) <= maxWidth) return { line, clipped: false };

  // Leave one column for the ellipsis, then walk back from the end while the
  // characters still fit.
  const budget = maxWidth - 1;
  const chars = Array.from(line);
  const kept: string[] = [];
  let used = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i];
    const cp = ch.codePointAt(0)!;
    if (isZeroWidthCodePoint(cp)) {
      // Zero-width marks render on whichever base character they trail; keep
      // them only if their base was kept as well.
      if (kept.length > 0) kept.push(ch);
      continue;
    }
    const w = isWideCodePoint(cp) ? 2 : 1;
    if (used + w > budget) break;
    kept.push(ch);
    used += w;
  }
  kept.reverse();
  return { line: `…${kept.join("")}`, clipped: true };
}

/**
 * Reduce one raw line to what a terminal actually shows: everything up to the
 * last `\r` is overwritten by what follows it (progress bars: "10%\r50%" shows
 * "50%"), and C0 controls (including a tab, which terminals expand to the next
 * tab stop no width table can predict) would otherwise corrupt the row.
 */
const controlChars = new RegExp(
  // Built from code points (like the ANSI pattern above) so the literal does
  // not trip the control-character rule.
  `[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  "g",
);

function normalizeDisplayLine(raw: string): string {
  let line = raw.replace(/\r+$/, "");
  const cr = line.lastIndexOf("\r");
  if (cr !== -1) line = line.slice(cr + 1);
  return line.replace(/\t/g, " ").replace(controlChars, "");
}

/**
 * Tail of a task's output, sized for a terminal panel.
 *
 * Unlike {@link getLastLines} — which only counts newlines and so returns one
 * 200 000-character line in full — this bounds the result on three axes:
 *
 * 1. **bytes**: at most `maxBytes` trailing bytes are read, so the cost is
 *    independent of how much the task printed. When the window starts
 *    mid-line, that partial line is dropped (same rule as
 *    `readTailTextSync`), unless the window is a single line with no newline
 *    at all — then its tail is what there is to show.
 * 2. **lines**: at most `maxLines` trailing lines are kept, after ANSI escape
 *    sequences are stripped and each line is resolved to its visible content
 *    (see {@link normalizeDisplayLine}).
 * 3. **width**: with `maxColumns`, a line wider than the panel is cut from the
 *    left so its tail survives behind a "…" — no wrapping, so one long line
 *    can never turn into ten rows.
 */
export function tailForDisplay(
  text: string,
  options: TailForDisplayOptions = {},
): TailForDisplayResult {
  const maxLines = options.maxLines ?? TASK_OUTPUT_TAIL_LINES;
  const maxBytes = options.maxBytes ?? TASK_OUTPUT_TAIL_BYTES;
  const maxColumns = options.maxColumns ?? 0;

  const sourceBytes = Buffer.byteLength(text, "utf8");
  if (!text || maxLines <= 0 || maxBytes <= 0) {
    return { lines: [], text: "", sourceBytes, truncated: text.length > 0 };
  }

  let windowed = text;
  const bytesTruncated = sourceBytes > maxBytes;
  if (bytesTruncated) {
    const buffer = Buffer.from(text, "utf8");
    // The cut can land inside a multibyte character; decoding replaces the
    // broken leading code point with U+FFFD, and the partial line goes away
    // below.
    windowed = buffer.subarray(buffer.length - maxBytes).toString("utf8");
  }

  let plain = stripAnsiColors(windowed);
  if (bytesTruncated) {
    const firstNewline = plain.indexOf("\n");
    if (firstNewline !== -1) plain = plain.slice(firstNewline + 1);
  }

  const rawLines = plain.split("\n");
  // A trailing newline leaves an empty last entry; it is not a line of output.
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const normalized = rawLines.map(normalizeDisplayLine);
  const linesDropped = normalized.length > maxLines;
  const kept = linesDropped ? normalized.slice(-maxLines) : normalized;

  let clipped = false;
  const lines = kept.map((line) => {
    if (maxColumns <= 0 || displayWidthOf(line) <= maxColumns) return line;
    const result = clipLineFromLeft(line, maxColumns);
    if (result.clipped) clipped = true;
    return result.line;
  });

  return {
    lines,
    text: lines.join("\n"),
    sourceBytes,
    truncated: bytesTruncated || linesDropped || clipped,
  };
}
