/**
 * The available-skills list, announced in the conversation as an attachment
 * instead of inside the Skill tool description.
 *
 * Why it cannot live in the description: tools[] sits in the cached prefix,
 * and the skill set is not a constant of the session. A skill directory refresh
 * (file watcher), an in-place plugin reload, or a subtree skill discovered
 * mid-conversation would rewrite the declaration and take the cached prefix
 * with it. The description is a pool-independent constant now; the list is
 * appended at the tail, where an addition invalidates nothing that already went
 * out.
 *
 * State lives in the history, not in the process: each announcement carries a
 * structured payload with the hash of the body it introduces. That makes
 * "has the model read this exact list, and is it still current" answerable
 * without remembering anything between turns, so compaction / rewind / process
 * restart all degrade to "nothing announced yet => announce the full list". A
 * duplicate is better than a loss.
 */
import { createHash } from "node:crypto";
import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type { AttachmentDraft, Message } from "../types/messaging.js";
import type { SkillMetadata } from "../types/skills.js";
import { isAttachmentBlock } from "./attachmentBlocks.js";

/** Structured payload of a skills listing attachment. */
export interface SkillListingPayload {
  /** Hash of the listing body as of this announcement. */
  hash: string;
  /** The listing body, kept so the fallback renderer can rebuild the text. */
  body: string;
}

/** What a later turn needs to compare against. */
export interface SkillListingMarker {
  /** Hash of the listing body as of this announcement. */
  hash: string;
}

/** Opens the list; one skill per line follows. */
const LISTING_HEADER =
  "Skills available for use with the Skill tool (name: when to use it):";

/** Shown when the list is empty but an earlier one had been announced. */
const EMPTY_NOTE =
  "No skills are currently available. The skill list an earlier message showed is no longer current.";

/**
 * Hard cap on one entry's description, in every tier and for every source --
 * builtin included. The listing is for discovery only: the Skill tool loads
 * the full body on invoke, so a verbose description buys nothing at selection
 * time and is re-billed on every cache_creation.
 */
export const MAX_LISTING_DESC_CHARS = 250;

/** Below this per-entry allowance the compact tier stops trying. */
const MIN_DESCRIPTION_CHARS = 20;

export const DEFAULT_SKILL_LISTING_CHAR_BUDGET = 8_000;

export function resolveSkillListingCharBudget(contextWindow: number): number {
  return Math.max(
    DEFAULT_SKILL_LISTING_CHAR_BUDGET,
    Math.floor(contextWindow * 4 * 0.02),
  );
}

function formatDescription(description: string, maxChars: number): string {
  const oneLine = description.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return oneLine.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

function renderLine(
  skill: SkillMetadata,
  maxDescription: number | null,
): string {
  if (maxDescription === null) return "- " + skill.name;
  const description = formatDescription(
    skill.description,
    Math.min(maxDescription, MAX_LISTING_DESC_CHARS),
  );
  return description ? "- " + skill.name + ": " + description : "- " + skill.name;
}

function prefixLength(skill: SkillMetadata): number {
  return ("- " + skill.name + ": ").length;
}

export function formatSkillsWithinBudget(
  skills: readonly SkillMetadata[],
  budgetChars: number = DEFAULT_SKILL_LISTING_CHAR_BUDGET,
): { body: string; omitted: number } {
  const sorted = [...skills].sort((a, b) => a.name.localeCompare(b.name));
  const assemble = (lines: string[], omitted = 0): string => {
    const tail = omitted > 0 ? ["- (" + omitted + " more skills not listed)"] : [];
    return [LISTING_HEADER, ...lines, ...tail].join("\n");
  };

  const full = sorted.map((skill) => renderLine(skill, MAX_LISTING_DESC_CHARS));
  const fullBody = assemble(full);
  if (fullBody.length <= budgetChars) return { body: fullBody, omitted: 0 };

  const isBuiltin = (skill: SkillMetadata) => skill.type === "builtin";
  const builtins = sorted.filter(isBuiltin);
  const rest = sorted.filter((skill) => !isBuiltin(skill));

  let reserved = LISTING_HEADER.length;
  for (const skill of builtins) {
    reserved += 1 + renderLine(skill, MAX_LISTING_DESC_CHARS).length;
  }
  const restOverhead = rest.reduce(
    (sum, skill) => sum + 1 + prefixLength(skill),
    0,
  );
  const maxDescChars =
    rest.length === 0
      ? 0
      : Math.floor((budgetChars - reserved - restOverhead) / rest.length);

  if (maxDescChars >= MIN_DESCRIPTION_CHARS) {
    const shared = sorted.map((skill) =>
      renderLine(
        skill,
        isBuiltin(skill) ? MAX_LISTING_DESC_CHARS : maxDescChars,
      ),
    );
    const sharedBody = assemble(shared);
    if (sharedBody.length <= budgetChars)
      return { body: sharedBody, omitted: 0 };
  }

  const names = sorted.map((skill) => renderLine(skill, null));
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

function parsePayload(value: unknown): SkillListingPayload | null {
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

/** Renderer fallback for a stored skill_listing attachment. */
export function renderSkillListingPayload(payload: unknown): string | null {
  const parsed = parsePayload(payload);
  if (!parsed || parsed.body.length === 0) return null;
  return wrapInSystemReminder(parsed.body);
}

/**
 * Read the last skills listing out of the history, or null when there is none
 * (or its payload is unreadable). Scanned from the tail and stopped at the
 * first matching attachment; only meta messages count.
 */
export function collectSkillListingState(
  messages: Message[],
): SkillListingMarker | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.isMeta !== true) continue;
    for (let blockIndex = message.blocks.length - 1; blockIndex >= 0; blockIndex--) {
      const block = message.blocks[blockIndex];
      if (!isAttachmentBlock(block, "skill_listing")) continue;
      const parsed = parsePayload(block.payload);
      return parsed ? { hash: parsed.hash } : null;
    }
  }

  return null;
}

/**
 * The next listing draft for this turn, or null when there is nothing to say.
 *
 * Decision table:
 *  - no skills and nothing ever announced -> silence;
 *  - no skills but a list is on record -> say so once;
 *  - nothing announced yet -> the full list;
 *  - the same hash -> silence;
 *  - anything else -> the full list.
 */
export function buildSkillListingAnnouncement(
  last: SkillListingMarker | null,
  skills: readonly SkillMetadata[],
  budgetChars: number = DEFAULT_SKILL_LISTING_CHAR_BUDGET,
): AttachmentDraft<"skill_listing", SkillListingPayload> | null {
  if (skills.length === 0) {
    if (last === null) return null;
    const hash = hashBody(EMPTY_NOTE);
    if (last.hash === hash) return null;
    return {
      kind: "skill_listing",
      payload: { hash, body: EMPTY_NOTE },
      rendered: wrapInSystemReminder(EMPTY_NOTE),
    };
  }

  const { body } = formatSkillsWithinBudget(skills, budgetChars);
  const hash = hashBody(body);
  if (last !== null && last.hash === hash) return null;

  return {
    kind: "skill_listing",
    payload: { hash, body },
    rendered: wrapInSystemReminder(body),
  };
}
