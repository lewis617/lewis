// Pure state and rendering for the bridge's process cards: one Feishu
// interactive card per run of tool calls that sits before an assistant text.
// The card is patched in place while those tools run (latest tool line plus
// elapsed time) and settled — tool count plus total time — as soon as the text
// that follows it is sent.

import {
  collapseWhitespace,
  describeToolInput,
  parseToolParameters,
} from "./render.js";

/** Feishu interactive card payload (schema 2.0), built here and sent by the adapter. */
export type TurnCardJson = Record<string, unknown>;

/** One tool-block snapshot: the fields a card line is made of. */
export interface CardToolInfo {
  name?: string;
  parameters?: string;
  compactParams?: string;
  stage?: string;
}

/** `12s`, `1m 3s` — compact elapsed time for the card line. */
export function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.round(elapsedMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/**
 * Calls that only wait for something already running (a background REPL
 * script). They say nothing about what is being worked on, so the line stays on
 * the call before them.
 */
const QUIET_TOOLS: ReadonlySet<string> = new Set(["Poll"]);

/**
 * What one call contributes to the card line. A call that brought its own
 * `description` names itself with it and drops the tool name (`compactParams`
 * wins when the daemon already summarized the call); everything else keeps
 * `name + compactParams`. A call whose arguments are still streaming, and a
 * wait-only call, have nothing to name yet, so the card keeps its previous line.
 */
export function formatCardToolLine(tool: CardToolInfo): string | undefined {
  if (tool.stage === "start" || tool.stage === "streaming") return undefined;
  const name = tool.name?.trim() ?? "";
  if (QUIET_TOOLS.has(name)) return undefined;
  const compact = collapseWhitespace(tool.compactParams ?? "");
  const description = describeToolInput(parseToolParameters(tool.parameters));
  if (description) return compact || description;
  if (compact) return name ? `${name} ${compact}` : compact;
  return name || undefined;
}

/** Running card line: the latest tool plus how long this card has been going. */
export function runningCardText(
  toolLine: string | undefined,
  elapsedMs: number,
): string {
  const elapsed = `用时 ${formatElapsed(elapsedMs)}`;
  // No tool line yet (the block only reached start/streaming): say what the
  // assistant is doing, with the same running clock as a tool line.
  if (!toolLine) return `正在思考 · ${elapsed}`;
  return `**${toolLine}** · ${elapsed}`;
}

/** Settled card line: how many tool calls this card counted and how long it took. */
export function settledCardText(
  toolCount: number,
  elapsedMs: number,
  aborted = false,
): string {
  const parts: string[] = [];
  if (aborted) parts.push("已中断");
  if (toolCount > 0) parts.push(`${toolCount} 次工具调用`);
  // A run that never called a tool still reports that the answer is in.
  else if (!aborted) parts.push("思考完成");
  parts.push(`用时 ${formatElapsed(elapsedMs)}`);
  return parts.join(" · ");
}

/** One-row interactive card (schema 2.0); `update_multi` keeps group chats in sync. */
export function buildProcessCard(text: string): TurnCardJson {
  return {
    schema: "2.0",
    config: { update_multi: true, width_mode: "fill" },
    body: { elements: [{ tag: "markdown", content: text }] },
  };
}

/**
 * One process card's state: which tool blocks it has already counted, the line
 * of the call that started last, and when the run began (for the elapsed time).
 */
export class ProcessCard {
  readonly startedAt: number;
  private readonly seenTools = new Set<string>();
  private calls = 0;
  private line?: string;

  constructor(startedAt: number) {
    this.startedAt = startedAt;
  }

  get toolCount(): number {
    return this.calls;
  }

  get toolLine(): string | undefined {
    return this.line;
  }

  /**
   * Count `key` once (a tool block streams many updates) and move the line to
   * `tool`'s once it has started executing. Returns whether the card changed.
   */
  noteTool(key: string, tool: CardToolInfo): boolean {
    let changed = false;
    if (key && !this.seenTools.has(key)) {
      this.seenTools.add(key);
      this.calls += 1;
      changed = true;
    }
    const line = formatCardToolLine(tool);
    if (line !== undefined && line !== this.line) {
      this.line = line;
      changed = true;
    }
    return changed;
  }

  /**
   * Replace the line with a status of its own (`压缩中`); `undefined` hands the
   * line back to the thinking / tool state.
   */
  setLine(line: string | undefined): void {
    this.line = line;
  }

  runningText(now: number): string {
    return runningCardText(this.line, now - this.startedAt);
  }

  settledText(now: number, aborted = false): string {
    return settledCardText(this.calls, now - this.startedAt, aborted);
  }
}
