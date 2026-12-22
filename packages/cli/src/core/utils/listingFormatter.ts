/**
 * Budgeted line rendering shared by the skill and subagent listings.
 *
 * Both listings are appended at the tail of the conversation, so their size is
 * paid for on every request after they land. The renderer therefore caps each
 * description, and when the whole list still exceeds the budget it compresses
 * the non-builtin descriptions to a shared per-entry allowance, then drops
 * descriptions, then cuts the tail and says how many entries were left out.
 *
 * The math below is the pre-delta formatter, unchanged — the budget behavior is
 * pinned by tests in skillListing.test.ts / agentListing.test.ts. What moved is
 * only the duplication between the two modules.
 */

/**
 * Hard cap on one entry's description, in every tier and for every source --
 * builtin included. The listing is for discovery only: the Skill tool loads
 * the full body on invoke, so a verbose description buys nothing at selection
 * time and is re-billed on every cache_creation.
 */
export const MAX_LISTING_DESC_CHARS = 250;

/** Below this per-entry allowance the compact tier stops trying. */
const MIN_DESCRIPTION_CHARS = 20;

export interface ListingFormatSpec<T> {
  /** Sort key; the body must be a pure function of the set, so order is fixed. */
  name: (item: T) => string;
  /** One line for an item; `null` maxDescription renders names only. */
  renderLine: (item: T, maxDescription: number | null) => string;
  /** Length of a line once its description is dropped. */
  prefixLength: (item: T) => number;
  /** Builtins keep their description for as long as anything keeps one. */
  isBuiltin: (item: T) => boolean;
  /** Noun in the omitted tail: `- (N more <noun> not listed)`. */
  omittedNoun: string;
}

/** Stable order: the rendered body must not depend on discovery order. */
export function sortByName<T>(
  items: readonly T[],
  name: (item: T) => string,
): T[] {
  return [...items].sort((a, b) => name(a).localeCompare(name(b)));
}

export function formatListingWithinBudget<T>(
  items: readonly T[],
  budgetChars: number,
  spec: ListingFormatSpec<T>,
  header: string,
): { body: string; omitted: number } {
  const sorted = sortByName(items, spec.name);
  const assemble = (lines: string[], omitted = 0): string => {
    const tail =
      omitted > 0
        ? ["- (" + omitted + " more " + spec.omittedNoun + " not listed)"]
        : [];
    return [header, ...lines, ...tail].join("\n");
  };

  const full = sorted.map((item) =>
    spec.renderLine(item, MAX_LISTING_DESC_CHARS),
  );
  const fullBody = assemble(full);
  if (fullBody.length <= budgetChars) return { body: fullBody, omitted: 0 };

  const builtins = sorted.filter(spec.isBuiltin);
  const rest = sorted.filter((item) => !spec.isBuiltin(item));

  let reserved = header.length;
  for (const item of builtins) {
    reserved += 1 + spec.renderLine(item, MAX_LISTING_DESC_CHARS).length;
  }
  const restOverhead = rest.reduce(
    (sum, item) => sum + 1 + spec.prefixLength(item),
    0,
  );
  const maxDescChars =
    rest.length === 0
      ? 0
      : Math.floor((budgetChars - reserved - restOverhead) / rest.length);

  if (maxDescChars >= MIN_DESCRIPTION_CHARS) {
    const shared = sorted.map((item) =>
      spec.renderLine(
        item,
        spec.isBuiltin(item) ? MAX_LISTING_DESC_CHARS : maxDescChars,
      ),
    );
    const sharedBody = assemble(shared);
    if (sharedBody.length <= budgetChars) return { body: sharedBody, omitted: 0 };
  }

  const names = sorted.map((item) => spec.renderLine(item, null));
  const nameBody = assemble(names);
  if (nameBody.length <= budgetChars) return { body: nameBody, omitted: 0 };

  const kept: string[] = [];
  let used = header.length + 1;
  for (const line of names) {
    if (used + line.length + 1 > budgetChars) break;
    kept.push(line);
    used += line.length + 1;
  }
  const omitted = names.length - kept.length;
  return { body: assemble(kept, omitted), omitted };
}
