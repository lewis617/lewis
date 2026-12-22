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
 * Announcements are incremental, the way Claude Code's skill_listing is. The
 * payload carries structured fields — `names` / `digests` for the entries it
 * introduces, `removedNames` for the ones it retires — and the state is rebuilt
 * by folding every skill_listing attachment in history (see
 * `collectSkillListingState`), not held in process memory. A turn therefore
 * announces only what the history does not already hold: new skills, skills
 * whose rendered line changed, and names that went away; nothing moved means
 * silence. With no attachment in history (first turn, compaction, rewind,
 * process restart) the whole list is announced instead: a duplicate is better
 * than a loss.
 *
 * The digest is taken over the item's untruncated canonical line, never over
 * the budget-compressed rendering. A budget cut that changes how an unchanged
 * skill is displayed must not read as a content change and re-announce it every
 * turn; conversely a real description/tool change still moves the digest.
 */
import { createHash } from "node:crypto";
import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type { AttachmentDraft, Message } from "../types/messaging.js";
import type { SkillMetadata } from "../types/skills.js";
import { isAttachmentBlock } from "./attachmentBlocks.js";
import {
  MAX_LISTING_DESC_CHARS,
  formatListingWithinBudget,
  sortByName,
  type ListingFormatSpec,
} from "./listingFormatter.js";

export { MAX_LISTING_DESC_CHARS };

/** Structured payload of one skills listing attachment (full or delta). */
export interface SkillListingPayload {
  /** Names introduced by this announcement: new skills and re-described ones. */
  names: string[];
  /** Digest of each introduced skill's canonical line, parallel to names. */
  digests: string[];
  /** Names retired by this announcement (empty-list notice retires them all). */
  removedNames: string[];
  /** True when this announcement is the whole list, not a delta. */
  isInitial: boolean;
  /**
   * True when the list is empty and this notice invalidates the earlier one.
   * Kept explicit so the history fold does not have to infer it from body text.
   */
  listEmpty: boolean;
  /** The rendered body, frozen at creation for the fallback renderer. */
  body: string;
}

/** Everything the history has already announced, folded in message order. */
export interface SkillListingState {
  /** name -> digest of the canonical line last announced for that skill. */
  announced: Map<string, string>;
  /** Whether the newest announcement stated that the list is empty. */
  isEmpty: boolean;
}

/** Opens the list; one skill per line follows. */
const LISTING_HEADER =
  "Skills available for use with the Skill tool (name: when to use it):";

/** Opens a delta listing: only entries that changed follow. */
const LISTING_DELTA_HEADER =
  "Skills added or updated (this adds to the skill list earlier in the conversation; it is not the full list):";

/** Opens the removed-entry section of a delta listing. */
const LISTING_REMOVED_HEADER = "Skills no longer available:";

/** Shown when the list is empty but an earlier one had been announced. */
const EMPTY_NOTE =
  "No skills are currently available. The skill list an earlier message showed is no longer current.";

export const DEFAULT_SKILL_LISTING_CHAR_BUDGET = 8_000;

export function resolveSkillListingCharBudget(contextWindow: number): number {
  return Math.max(
    DEFAULT_SKILL_LISTING_CHAR_BUDGET,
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

const SKILL_FORMAT: ListingFormatSpec<SkillMetadata> = {
  name: (skill) => skill.name,
  renderLine,
  prefixLength,
  isBuiltin: (skill) => skill.type === "builtin",
  omittedNoun: "skills",
};

export function formatSkillsWithinBudget(
  skills: readonly SkillMetadata[],
  budgetChars: number = DEFAULT_SKILL_LISTING_CHAR_BUDGET,
): { body: string; omitted: number } {
  return formatListingWithinBudget(
    skills,
    budgetChars,
    SKILL_FORMAT,
    LISTING_HEADER,
  );
}

/**
 * The skill's canonical full line — name plus the whole one-line description,
 * with no character cap and no budget compression. This is what the digest
 * covers, so how the budget happens to truncate a rendering never enters the
 * "has this skill changed" answer.
 */
function canonicalSkillLine(skill: SkillMetadata): string {
  const description = squashDescription(skill.description);
  return description
    ? "- " + skill.name + ": " + description
    : "- " + skill.name;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function skillDigest(skill: SkillMetadata): string {
  return hashText(canonicalSkillLine(skill));
}

function parsePayload(value: unknown): SkillListingPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (!Array.isArray(candidate.names) || !Array.isArray(candidate.digests)) {
    return null;
  }
  if (!candidate.names.every((name): name is string => typeof name === "string")) {
    return null;
  }
  if (
    !candidate.digests.every((digest): digest is string => typeof digest === "string")
  ) {
    return null;
  }
  if (candidate.names.length !== candidate.digests.length) return null;
  if (
    !Array.isArray(candidate.removedNames) ||
    !candidate.removedNames.every(
      (name): name is string => typeof name === "string",
    )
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
    names: [...candidate.names],
    digests: [...candidate.digests],
    removedNames: [...candidate.removedNames],
    isInitial: candidate.isInitial,
    listEmpty: candidate.listEmpty,
    body: typeof candidate.body === "string" ? candidate.body : "",
  };
}

/**
 * Payloads written before this listing became incremental (`{ hash, body }`).
 * They still state "a full list was announced, membership unknown", so folding
 * one leaves the history with no announced names and the next turn re-announces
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

/** Renderer fallback for a stored skill_listing attachment. */
export function renderSkillListingPayload(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const { body } = payload as { body?: unknown };
  if (typeof body !== "string" || body.length === 0) return null;
  return wrapInSystemReminder(body);
}

/**
 * Fold every skill_listing attachment in the history into the announced set, or
 * null when there is none (or none readable).
 *
 * Attachments are folded in message order: an initial listing resets the set,
 * each delta applies its names/digests and removals, and an empty-list notice
 * clears it. Only meta messages count — prose that resembles an announcement (a
 * reply explaining the mechanism, a hook echoing one) is not a statement about
 * the skill set.
 */
export function collectSkillListingState(
  messages: Message[],
): SkillListingState | null {
  const announced = new Map<string, string>();
  let isEmpty = false;
  let sawListing = false;

  for (const message of messages) {
    if (message.isMeta !== true) continue;
    for (const block of message.blocks) {
      if (!isAttachmentBlock(block, "skill_listing")) continue;

      const payload = parsePayload(block.payload);
      if (payload) {
        sawListing = true;
        if (payload.isInitial) announced.clear();
        payload.names.forEach((name, index) => {
          announced.set(name, payload.digests[index]);
        });
        for (const name of payload.removedNames) announced.delete(name);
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
  added: readonly SkillMetadata[],
  removedNames: readonly string[],
  budgetChars: number,
): string {
  const sections: string[] = [];
  const removedSection =
    removedNames.length > 0
      ? [
          LISTING_REMOVED_HEADER,
          ...removedNames.map((name) => "- " + name),
        ].join("\n")
      : "";

  if (added.length > 0) {
    // The removed block is part of the same message, so it comes out of the
    // budget before the added lines are compressed.
    const reserve = removedSection ? removedSection.length + 2 : 0;
    const { body } = formatListingWithinBudget(
      added,
      Math.max(0, budgetChars - reserve),
      SKILL_FORMAT,
      LISTING_DELTA_HEADER,
    );
    sections.push(body);
  }

  if (removedSection) sections.push(removedSection);
  return sections.join("\n\n");
}

/**
 * The next listing draft for this turn, or null when there is nothing to say.
 *
 * Decision table:
 *  - no skills, nothing ever announced -> silence;
 *  - no skills, history says the list is already empty -> silence;
 *  - no skills, history still holds entries -> the empty-list notice;
 *  - nothing announced yet (or only an empty list) -> the full list;
 *  - entries added, re-described or removed -> a delta with only those;
 *  - nothing moved -> silence.
 */
export function buildSkillListingAnnouncement(
  state: SkillListingState | null,
  skills: readonly SkillMetadata[],
  budgetChars: number = DEFAULT_SKILL_LISTING_CHAR_BUDGET,
): AttachmentDraft<"skill_listing", SkillListingPayload> | null {
  if (skills.length === 0) {
    if (state === null || state.isEmpty) return null;
    const removedNames = [...state.announced.keys()].sort();
    return {
      kind: "skill_listing",
      payload: {
        names: [],
        digests: [],
        removedNames,
        isInitial: false,
        listEmpty: true,
        body: EMPTY_NOTE,
      },
      rendered: wrapInSystemReminder(EMPTY_NOTE),
    };
  }

  const sorted = sortByName(skills, (skill) => skill.name);
  const current = new Map(
    sorted.map((skill) => [skill.name, skillDigest(skill)] as const),
  );
  const previous = state?.announced ?? new Map<string, string>();

  const added = sorted.filter(
    (skill) => previous.get(skill.name) !== current.get(skill.name),
  );
  const removedNames = [...previous.keys()]
    .filter((name) => !current.has(name))
    .sort();

  if (added.length === 0 && removedNames.length === 0) return null;

  // No announced names on record means the model is not holding a list: either
  // this is the first announcement, or history ends in an empty-list notice.
  const isInitial = previous.size === 0;

  if (isInitial) {
    const { body } = formatSkillsWithinBudget(sorted, budgetChars);
    const payload: SkillListingPayload = {
      names: sorted.map((skill) => skill.name),
      digests: sorted.map((skill) => current.get(skill.name)!),
      removedNames: [],
      isInitial: true,
      listEmpty: false,
      body,
    };
    return {
      kind: "skill_listing",
      payload,
      rendered: wrapInSystemReminder(body),
    };
  }

  const body = renderDeltaBody(added, removedNames, budgetChars);
  const payload: SkillListingPayload = {
    names: added.map((skill) => skill.name),
    digests: added.map((skill) => current.get(skill.name)!),
    removedNames,
    isInitial: false,
    listEmpty: false,
    body,
  };
  return {
    kind: "skill_listing",
    payload,
    rendered: wrapInSystemReminder(body),
  };
}
