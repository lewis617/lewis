/**
 * The available-subagent list, announced in the conversation as an attachment
 * instead of inside the Agent tool description.
 *
 * Same argument as utils/skillListing.ts: the subagent set moves while a
 * session runs (MCP connect/drop, plugin reload, permission changes). The list
 * is appended at the tail where it cannot rewrite the cached tools[] prefix.
 *
 * State lives in the history, not in the process: each announcement carries a
 * structured payload with the hash of the body it introduces. Compaction,
 * rewind and process restart all degrade to "nothing announced yet => announce
 * the full list". There is no delta (same reasoning as skillListing.ts).
 */
import { createHash } from "node:crypto";
import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type { AttachmentDraft, Message } from "../types/messaging.js";
import { isAttachmentBlock } from "./attachmentBlocks.js";
import type { SubagentConfiguration } from "./subagentParser.js";

/** Structured payload of a subagent listing attachment. */
export interface AgentListingPayload {
  /** Hash of the listing body as of this announcement. */
  hash: string;
  /** The listing body, kept so the fallback renderer can rebuild the text. */
  body: string;
}

/** What a later turn needs to compare against. */
export interface AgentListingMarker {
  /** Hash of the listing body as of this announcement. */
  hash: string;
}

/** Opens the list; one subagent per line follows. */
const LISTING_HEADER =
  "Subagents available for use with the Agent tool (name: when to use it):";

/** Shown when the list is empty but an earlier one had been announced. */
const EMPTY_NOTE =
  "No subagents are currently available. The subagent list an earlier message showed is no longer current.";

export const MAX_LISTING_DESC_CHARS = 250;

const MIN_DESCRIPTION_CHARS = 20;

export const DEFAULT_AGENT_LISTING_CHAR_BUDGET = 8_000;

export function resolveAgentListingCharBudget(contextWindow: number): number {
  return Math.max(
    DEFAULT_AGENT_LISTING_CHAR_BUDGET,
    Math.floor(contextWindow * 4 * 0.02),
  );
}

function formatDescription(description: string, maxChars: number): string {
  const oneLine = description.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return oneLine.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

/** What a subagent can reach, plus whether it isolates itself. */
function toolsSuffix(config: SubagentConfiguration): string {
  const tools = config.tools?.length
    ? " (Tools: " + config.tools.join(", ") + ")"
    : config.disallowedTools?.length
      ? " (Tools: All except " + config.disallowedTools.join(", ") + ")"
      : " (Tools: *)";
  const isolation =
    config.isolation === "worktree" ? " (isolation: worktree)" : "";
  return tools + isolation;
}

export function formatAgentLine(config: SubagentConfiguration): string {
  return "- " + config.name + ": " + config.description + toolsSuffix(config);
}

function renderLine(
  config: SubagentConfiguration,
  maxDescription: number | null,
): string {
  const suffix = toolsSuffix(config);
  if (maxDescription === null) return "- " + config.name + suffix;
  const description = formatDescription(
    config.description,
    Math.min(maxDescription, MAX_LISTING_DESC_CHARS),
  );
  return description
    ? "- " + config.name + ": " + description + suffix
    : "- " + config.name + suffix;
}

function prefixLength(config: SubagentConfiguration): number {
  return ("- " + config.name + ": ").length + toolsSuffix(config).length;
}

export function formatAgentsWithinBudget(
  configs: readonly SubagentConfiguration[],
  budgetChars: number = DEFAULT_AGENT_LISTING_CHAR_BUDGET,
): { body: string; omitted: number } {
  const sorted = [...configs].sort((a, b) => a.name.localeCompare(b.name));
  const assemble = (lines: string[], omitted = 0): string => {
    const tail =
      omitted > 0 ? ["- (" + omitted + " more subagents not listed)"] : [];
    return [LISTING_HEADER, ...lines, ...tail].join("\n");
  };

  const full = sorted.map((config) =>
    renderLine(config, MAX_LISTING_DESC_CHARS),
  );
  const fullBody = assemble(full);
  if (fullBody.length <= budgetChars) return { body: fullBody, omitted: 0 };

  const isBuiltin = (config: SubagentConfiguration) =>
    config.scope === "builtin";
  const builtins = sorted.filter(isBuiltin);
  const rest = sorted.filter((config) => !isBuiltin(config));

  let reserved = LISTING_HEADER.length;
  for (const config of builtins) {
    reserved += 1 + renderLine(config, MAX_LISTING_DESC_CHARS).length;
  }
  const restOverhead = rest.reduce(
    (sum, config) => sum + 1 + prefixLength(config),
    0,
  );
  const maxDescChars =
    rest.length === 0
      ? 0
      : Math.floor((budgetChars - reserved - restOverhead) / rest.length);

  if (maxDescChars >= MIN_DESCRIPTION_CHARS) {
    const shared = sorted.map((config) =>
      renderLine(
        config,
        isBuiltin(config) ? MAX_LISTING_DESC_CHARS : maxDescChars,
      ),
    );
    const sharedBody = assemble(shared);
    if (sharedBody.length <= budgetChars)
      return { body: sharedBody, omitted: 0 };
  }

  const names = sorted.map((config) => renderLine(config, null));
  const nameBody = assemble(names);
  if (nameBody.length <= budgetChars) return { body: nameBody, omitted: 0 };

  const kept: string[] = [];
  let used = LISTING_HEADER.length + 1;
  for (const line of names) {
    if (used + line.length + 1 > budgetChars) break;
    kept.push(line);
    used += line.length + 1;
  }
  const omitted = names.length - kept.length;
  return { body: assemble(kept, omitted), omitted };
}

function hashBody(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, 12);
}

function parsePayload(value: unknown): AgentListingPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as { hash?: unknown; body?: unknown };
  if (typeof candidate.hash !== "string") return null;
  return {
    hash: candidate.hash,
    body: typeof candidate.body === "string" ? candidate.body : "",
  };
}

/** Renderer fallback for a stored agent_listing attachment. */
export function renderAgentListingPayload(payload: unknown): string | null {
  const parsed = parsePayload(payload);
  if (!parsed || parsed.body.length === 0) return null;
  return wrapInSystemReminder(parsed.body);
}

/**
 * Read the last subagent listing out of the history, or null when there is
 * none (or its payload is unreadable). Scanned from the tail and stopped at
 * the first matching attachment; only meta messages count.
 */
export function collectAgentListingState(
  messages: Message[],
): AgentListingMarker | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.isMeta !== true) continue;
    for (let blockIndex = message.blocks.length - 1; blockIndex >= 0; blockIndex--) {
      const block = message.blocks[blockIndex];
      if (!isAttachmentBlock(block, "agent_listing")) continue;
      const parsed = parsePayload(block.payload);
      return parsed ? { hash: parsed.hash } : null;
    }
  }

  return null;
}

/**
 * The next listing draft for this turn, or null when there is nothing to say.
 */
export function buildAgentListingAnnouncement(
  last: AgentListingMarker | null,
  configs: readonly SubagentConfiguration[],
  budgetChars: number = DEFAULT_AGENT_LISTING_CHAR_BUDGET,
): AttachmentDraft<"agent_listing", AgentListingPayload> | null {
  if (configs.length === 0) {
    if (last === null) return null;
    const hash = hashBody(EMPTY_NOTE);
    if (last.hash === hash) return null;
    return {
      kind: "agent_listing",
      payload: { hash, body: EMPTY_NOTE },
      rendered: wrapInSystemReminder(EMPTY_NOTE),
    };
  }

  const { body } = formatAgentsWithinBudget(configs, budgetChars);
  const hash = hashBody(body);
  if (last !== null && last.hash === hash) return null;

  return {
    kind: "agent_listing",
    payload: { hash, body },
    rendered: wrapInSystemReminder(body),
  };
}
