/**
 * The available-subagent list, announced in the conversation as an attachment
 * instead of inside the Agent tool description.
 *
 * Same argument as utils/skillListing.ts: the subagent set moves while a
 * session runs (MCP connect/drop, plugin reload, permission changes). The list
 * is appended at the tail where it cannot rewrite the cached tools[] prefix.
 *
 * Announcements are incremental, the way Claude Code's agent_listing_delta is:
 * the payload carries the types this message introduces (`addedTypes` with their
 * `digests` and rendered `addedLines`) and the types it retires
 * (`removedTypes`), and the state is rebuilt by folding every agent_listing
 * attachment in history (see `collectAgentListingState`), not held in process
 * memory. Compaction, rewind and process restart leave no history, which
 * degrades to announcing the full list: a duplicate is better than a loss.
 *
 * A digest covers the type's untruncated canonical line (description, tools,
 * disallowed tools, isolation), so a re-described subagent is announced again
 * while budget compression of an unchanged one is not mistaken for a change.
 */
import { createHash } from "node:crypto";
import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type { AttachmentDraft, Message } from "../types/messaging.js";
import { isAttachmentBlock } from "./attachmentBlocks.js";
import {
  MAX_LISTING_DESC_CHARS,
  formatListingWithinBudget,
  sortByName,
  type ListingFormatSpec,
} from "./listingFormatter.js";
import type { SubagentConfiguration } from "./subagentParser.js";

export { MAX_LISTING_DESC_CHARS };

/** Structured payload of one subagent listing attachment (full or delta). */
export interface AgentListingPayload {
  /** Types introduced by this announcement: new subagents and re-described ones. */
  addedTypes: string[];
  /** Digest of each added type's canonical line, parallel to addedTypes. */
  digests: string[];
  /** Rendered full lines, parallel to addedTypes (per-entry cap applied). */
  addedLines: string[];
  /** Types that are no longer available (sorted). */
  removedTypes: string[];
  /** True when this announcement is the whole list, not a delta. */
  isInitial: boolean;
  /** True when the list is empty and this notice invalidates the earlier one. */
  listEmpty: boolean;
  /** The rendered body, frozen at creation for the fallback renderer. */
  body: string;
}

/** Everything the history has already announced, folded in message order. */
export interface AgentListingState {
  /** type -> digest of the canonical line last announced for that subagent. */
  announced: Map<string, string>;
  /** Whether the newest announcement stated that the list is empty. */
  isEmpty: boolean;
}

/** Opens the list; one subagent per line follows. */
const LISTING_HEADER =
  "Subagents available for use with the Agent tool (name: when to use it):";

/** Opens a delta listing: only entries that changed follow. */
const LISTING_DELTA_HEADER =
  "Subagents added or updated (this adds to the subagent list earlier in the conversation; it is not the full list):";

/** Opens the removed-entry section of a delta listing. */
const LISTING_REMOVED_HEADER = "Subagents no longer available:";

/** Shown when the list is empty but an earlier one had been announced. */
const EMPTY_NOTE =
  "No subagents are currently available. The subagent list an earlier message showed is no longer current.";

export const DEFAULT_AGENT_LISTING_CHAR_BUDGET = 8_000;

export function resolveAgentListingCharBudget(contextWindow: number): number {
  return Math.max(
    DEFAULT_AGENT_LISTING_CHAR_BUDGET,
    Math.floor(contextWindow * 4 * 0.02),
  );
}

function squashDescription(description: string): string {
  return description.replace(/\s+/g, " ").trim();
}

function formatDescription(description: string, maxChars: number): string {
  const oneLine = squashDescription(description);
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

const AGENT_FORMAT: ListingFormatSpec<SubagentConfiguration> = {
  name: (config) => config.name,
  renderLine,
  prefixLength,
  isBuiltin: (config) => config.scope === "builtin",
  omittedNoun: "subagents",
};

export function formatAgentsWithinBudget(
  configs: readonly SubagentConfiguration[],
  budgetChars: number = DEFAULT_AGENT_LISTING_CHAR_BUDGET,
): { body: string; omitted: number } {
  return formatListingWithinBudget(
    configs,
    budgetChars,
    AGENT_FORMAT,
    LISTING_HEADER,
  );
}

/**
 * The subagent's canonical full line — name, whole one-line description and
 * tool/isolation suffix, with no character cap and no budget compression.
 */
function canonicalAgentLine(config: SubagentConfiguration): string {
  const description = squashDescription(config.description);
  return (
    "- " +
    config.name +
    (description ? ": " + description : "") +
    toolsSuffix(config)
  );
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function agentDigest(config: SubagentConfiguration): string {
  return hashText(canonicalAgentLine(config));
}

function parsePayload(value: unknown): AgentListingPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (
    !Array.isArray(candidate.addedTypes) ||
    !Array.isArray(candidate.digests) ||
    !Array.isArray(candidate.addedLines) ||
    !Array.isArray(candidate.removedTypes)
  ) {
    return null;
  }
  const isStringArray = (input: unknown): input is string[] =>
    Array.isArray(input) && input.every((item) => typeof item === "string");
  if (
    !isStringArray(candidate.addedTypes) ||
    !isStringArray(candidate.digests) ||
    !isStringArray(candidate.addedLines) ||
    !isStringArray(candidate.removedTypes)
  ) {
    return null;
  }
  if (
    candidate.addedTypes.length !== candidate.digests.length ||
    candidate.addedTypes.length !== candidate.addedLines.length
  ) {
    return null;
  }
  if (
    typeof candidate.isInitial !== "boolean" ||
    typeof candidate.listEmpty !== "boolean"
  ) {
    return null;
  }
  return {
    addedTypes: [...candidate.addedTypes],
    digests: [...candidate.digests],
    addedLines: [...candidate.addedLines],
    removedTypes: [...candidate.removedTypes],
    isInitial: candidate.isInitial,
    listEmpty: candidate.listEmpty,
    body: typeof candidate.body === "string" ? candidate.body : "",
  };
}

/**
 * Payloads written before this listing became incremental (`{ hash, body }`).
 * They still state "a full list was announced, membership unknown", so folding
 * one leaves the history with no announced types and the next turn re-announces
 * the full list rather than trusting nothing.
 */
function parseLegacyPayload(value: unknown): { body: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as { hash?: unknown; body?: unknown };
  if (typeof candidate.hash !== "string" && typeof candidate.body !== "string") {
    return null;
  }
  return { body: typeof candidate.body === "string" ? candidate.body : "" };
}

/** Renderer fallback for a stored agent_listing attachment. */
export function renderAgentListingPayload(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const { body } = payload as { body?: unknown };
  if (typeof body !== "string" || body.length === 0) return null;
  return wrapInSystemReminder(body);
}

/**
 * Fold every agent_listing attachment in the history into the announced set, or
 * null when there is none (or none readable). Attachments are folded in message
 * order; only meta messages count.
 */
export function collectAgentListingState(
  messages: Message[],
): AgentListingState | null {
  const announced = new Map<string, string>();
  let isEmpty = false;
  let sawListing = false;

  for (const message of messages) {
    if (message.isMeta !== true) continue;
    for (const block of message.blocks) {
      if (!isAttachmentBlock(block, "agent_listing")) continue;

      const payload = parsePayload(block.payload);
      if (payload) {
        sawListing = true;
        if (payload.isInitial) announced.clear();
        payload.addedTypes.forEach((type, index) => {
          announced.set(type, payload.digests[index]);
        });
        for (const type of payload.removedTypes) announced.delete(type);
        if (payload.listEmpty) {
          announced.clear();
          isEmpty = true;
        } else {
          isEmpty = false;
        }
        continue;
      }

      const legacy = parseLegacyPayload(block.payload);
      if (!legacy) continue;
      sawListing = true;
      announced.clear();
      isEmpty = legacy.body === EMPTY_NOTE;
    }
  }

  return sawListing ? { announced, isEmpty } : null;
}

/** Render the added/changed block and the removed block of a delta body. */
function renderDeltaBody(
  added: readonly SubagentConfiguration[],
  removedTypes: readonly string[],
  budgetChars: number,
): string {
  const sections: string[] = [];
  const removedSection =
    removedTypes.length > 0
      ? [
          LISTING_REMOVED_HEADER,
          ...removedTypes.map((type) => "- " + type),
        ].join("\n")
      : "";

  if (added.length > 0) {
    const reserve = removedSection ? removedSection.length + 2 : 0;
    const { body } = formatListingWithinBudget(
      added,
      Math.max(0, budgetChars - reserve),
      AGENT_FORMAT,
      LISTING_DELTA_HEADER,
    );
    sections.push(body);
  }

  if (removedSection) sections.push(removedSection);
  return sections.join("\n\n");
}

/**
 * The next listing draft for this turn, or null when there is nothing to say.
 */
export function buildAgentListingAnnouncement(
  state: AgentListingState | null,
  configs: readonly SubagentConfiguration[],
  budgetChars: number = DEFAULT_AGENT_LISTING_CHAR_BUDGET,
): AttachmentDraft<"agent_listing", AgentListingPayload> | null {
  if (configs.length === 0) {
    if (state === null || state.isEmpty) return null;
    const removedTypes = [...state.announced.keys()].sort();
    return {
      kind: "agent_listing",
      payload: {
        addedTypes: [],
        digests: [],
        addedLines: [],
        removedTypes,
        isInitial: false,
        listEmpty: true,
        body: EMPTY_NOTE,
      },
      rendered: wrapInSystemReminder(EMPTY_NOTE),
    };
  }

  const sorted = sortByName(configs, (config) => config.name);
  const current = new Map(
    sorted.map((config) => [config.name, agentDigest(config)] as const),
  );
  const previous = state?.announced ?? new Map<string, string>();

  const added = sorted.filter(
    (config) => previous.get(config.name) !== current.get(config.name),
  );
  const removedTypes = [...previous.keys()]
    .filter((name) => !current.has(name))
    .sort();

  if (added.length === 0 && removedTypes.length === 0) return null;

  const isInitial = previous.size === 0;

  if (isInitial) {
    const { body } = formatAgentsWithinBudget(sorted, budgetChars);
    const payload: AgentListingPayload = {
      addedTypes: sorted.map((config) => config.name),
      digests: sorted.map((config) => current.get(config.name)!),
      addedLines: sorted.map((config) => renderLine(config, MAX_LISTING_DESC_CHARS)),
      removedTypes: [],
      isInitial: true,
      listEmpty: false,
      body,
    };
    return {
      kind: "agent_listing",
      payload,
      rendered: wrapInSystemReminder(body),
    };
  }

  const body = renderDeltaBody(added, removedTypes, budgetChars);
  const payload: AgentListingPayload = {
    addedTypes: added.map((config) => config.name),
    digests: added.map((config) => current.get(config.name)!),
    addedLines: added.map((config) => renderLine(config, MAX_LISTING_DESC_CHARS)),
    removedTypes,
    isInitial: false,
    listEmpty: false,
    body,
  };
  return {
    kind: "agent_listing",
    payload,
    rendered: wrapInSystemReminder(body),
  };
}
