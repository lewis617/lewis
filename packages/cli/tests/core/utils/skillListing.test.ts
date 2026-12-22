import { describe, it, expect } from "vitest";
import type { Message } from "@core/types/messaging.js";
import type { SkillMetadata } from "@core/types/skills.js";
import {
  DEFAULT_SKILL_LISTING_CHAR_BUDGET,
  buildSkillListingAnnouncement,
  collectSkillListingState,
  formatSkillsWithinBudget,
  renderSkillListingPayload,
  type SkillListingPayload,
} from "@core/utils/skillListing.js";
import { createAttachmentBlock } from "@core/utils/attachmentBlocks.js";

function skill(
  name: string,
  description: string,
  type: SkillMetadata["type"] = "project",
): SkillMetadata {
  return {
    name,
    description,
    type,
    skillPath: `/skills/${name}`,
  };
}

interface ListingDraft {
  kind: "skill_listing";
  payload: SkillListingPayload;
  rendered: string;
}

/** A meta message carrying the attachment draft, i.e. what the announcement writes. */
function metaMessage(draft: ListingDraft, id = "m"): Message {
  return {
    id,
    role: "user",
    timestamp: "2026-10-01T00:00:00.000Z",
    isMeta: true,
    blocks: [createAttachmentBlock(draft.kind, draft.payload, draft.rendered)],
  };
}

/** Append a draft's meta message to the history, the way the manager does. */
function push(messages: Message[], draft: ListingDraft | null): void {
  expect(draft).not.toBeNull();
  messages.push(metaMessage(draft!, "m" + messages.length));
}

function brokenMetaMessage(payload: unknown, id = "m"): Message {
  return {
    id,
    role: "user",
    timestamp: "2026-10-01T00:00:00.000Z",
    isMeta: true,
    blocks: [
      createAttachmentBlock("skill_listing", payload, "<system-reminder>\n</system-reminder>"),
    ],
  };
}

function plainMessage(content: string, id = "m"): Message {
  return {
    id,
    role: "assistant",
    timestamp: "2026-10-01T00:00:00.000Z",
    blocks: [{ type: "text", content }],
  };
}

function bodyOf(rendered: string): string {
  const lines = rendered.split("\n");
  expect(lines[0]).toBe("<system-reminder>");
  expect(lines[lines.length - 1]).toBe("</system-reminder>");
  return lines.slice(1, -1).join("\n");
}

describe("formatSkillsWithinBudget", () => {
  it("renders one sorted line per skill under a header", () => {
    const { body, omitted } = formatSkillsWithinBudget([
      skill("zebra", "does stripes"),
      skill("alpha", "does letters"),
    ]);

    expect(body).toBe(
      [
        "Skills available for use with the Skill tool (name: when to use it):",
        "- alpha: does letters",
        "- zebra: does stripes",
      ].join("\n"),
    );
    expect(omitted).toBe(0);
  });

  it("squashes a multi-line description onto the skill's line", () => {
    const { body } = formatSkillsWithinBudget([
      skill("alpha", "line one\n\n  line   two"),
    ]);

    expect(body).toContain("- alpha: line one line two");
    expect(body.split("\n")).toHaveLength(2);
  });

  it("omits the separator when a skill has no description", () => {
    const { body } = formatSkillsWithinBudget([skill("alpha", "")]);

    expect(body.split("\n")).toEqual([
      "Skills available for use with the Skill tool (name: when to use it):",
      "- alpha",
    ]);
  });

  it("produces the same body for the same set in a different order", () => {
    const forward = formatSkillsWithinBudget([
      skill("alpha", "a"),
      skill("beta", "b"),
    ]).body;
    const reverse = formatSkillsWithinBudget([
      skill("beta", "b"),
      skill("alpha", "a"),
    ]).body;

    // The body is the announcement's stable text, so discovery order must not
    // reach it — otherwise two sessions with the same skills would disagree.
    expect(forward).toBe(reverse);
  });

  it("keeps full descriptions while they fit", () => {
    const long = "x".repeat(200);
    const { body } = formatSkillsWithinBudget(
      [skill("alpha", long), skill("zulu", long, "builtin")],
      10_000,
    );

    expect(body).toContain(`- alpha: ${long}`);
    expect(body).toContain(`- zulu: ${long}`);
  });

  it("caps every description at 250 chars, builtin included", () => {
    const long = "x".repeat(5_000);
    const { body } = formatSkillsWithinBudget([
      skill("alpha", long, "builtin"),
    ]);

    // The listing is for discovery; the body loads on invoke. A description
    // longer than this is paid for on every cache_creation and buys nothing.
    expect(body).toContain(`- alpha: ${"x".repeat(249)}…`);
  });

  it("shares the leftover budget between non-builtin skills instead of cutting each to a fixed length", () => {
    // Two 200-char non-builtin descriptions plus one builtin. One character
    // short of the full rendering, the builtin keeps its text and every other
    // skill gets what is left over, divided evenly — close to 200 here. The
    // fixed 80-char cut this replaced left 81% of the budget unused.
    const long = "x".repeat(200);
    const skills = [
      skill("alpha", long),
      skill("bravo", long),
      skill("zulu", long, "builtin"),
    ];
    const fullBody = formatSkillsWithinBudget(skills, 10_000).body;
    const { body, omitted } = formatSkillsWithinBudget(
      skills,
      fullBody.length - 1,
    );

    // A builtin is what the model is expected to recognise unaided, so it keeps
    // its description for as long as anything keeps one.
    expect(body).toContain(`- zulu: ${long}`);
    for (const name of ["alpha", "bravo"]) {
      const line = body
        .split("\n")
        .find((candidate) => candidate.startsWith(`- ${name}: `));
      const description = line!.slice(`- ${name}: `.length);
      expect(description.length).toBeGreaterThan(180);
      expect(description.endsWith("…")).toBe(true);
    }
    expect(body.length).toBeLessThanOrEqual(fullBody.length - 1);
    expect(omitted).toBe(0);
  });

  it("drops every description before it drops a name", () => {
    const long = "x".repeat(200);
    const skills = [skill("alpha", long), skill("zulu", long, "builtin")];
    // Room for both names and nothing else: the even share falls under the
    // 20-char shred threshold, so descriptions go rather than shrink.
    const namesOnly = formatSkillsWithinBudget(skills, 100).body;
    const { body } = formatSkillsWithinBudget(skills, namesOnly.length);

    // A skill whose name the model never sees cannot be invoked at all; a missing
    // description only makes selection worse.
    expect(body.split("\n").slice(1)).toEqual(["- alpha", "- zulu"]);
  });

  it("truncates the tail and counts it when even the names do not fit", () => {
    const skills = [
      skill("alpha", "a"),
      skill("bravo", "b"),
      skill("zulu", "z"),
    ];
    // An empty list renders the header alone, which is the exact amount of room
    // the header takes out of the budget.
    const header = formatSkillsWithinBudget([]).body;
    const { body, omitted } = formatSkillsWithinBudget(
      skills,
      // Room for the header plus exactly one name line.
      header.length + "- alpha".length + 2,
    );

    expect(body.split("\n")).toEqual([
      header,
      "- alpha",
      "- (2 more skills not listed)",
    ]);
    expect(omitted).toBe(2);
  });

  it("handles a budget with no room for a single name", () => {
    const { body, omitted } = formatSkillsWithinBudget(
      [skill("alpha", "a"), skill("bravo", "b")],
      1,
    );

    expect(omitted).toBe(2);
    expect(body).not.toContain("- alpha");
    expect(body).toContain("- (2 more skills not listed)");
  });

  it("treats the default budget as a usable list", () => {
    const { body, omitted } = formatSkillsWithinBudget([skill("alpha", "a")]);

    expect(body).toContain("- alpha: a");
    expect(omitted).toBe(0);
    expect(DEFAULT_SKILL_LISTING_CHAR_BUDGET).toBeGreaterThan(body.length);
  });
});

describe("collectSkillListingState", () => {
  it("returns null when no listing was ever announced", () => {
    expect(collectSkillListingState([])).toBeNull();
    expect(
      collectSkillListingState([plainMessage("no marker here")]),
    ).toBeNull();
  });

  it("reads the structured payload the announcement wrote", () => {
    const draft = buildSkillListingAnnouncement(null, [skill("alpha", "a")])!;

    const state = collectSkillListingState([metaMessage(draft)]);

    expect(state).not.toBeNull();
    expect(state!.announced.get("alpha")).toBe(draft.payload.digests[0]);
    expect(state!.announced.size).toBe(1);
    expect(state!.isEmpty).toBe(false);
  });

  it("folds multiple announcements into the accumulated set", () => {
    const messages: Message[] = [];
    const first = buildSkillListingAnnouncement(null, [skill("alpha", "a")])!;
    push(messages, first);
    const second = buildSkillListingAnnouncement(
      collectSkillListingState(messages),
      [skill("alpha", "a"), skill("beta", "b")],
    )!;
    push(messages, second);

    const state = collectSkillListingState(messages)!;
    expect([...state.announced.keys()].sort()).toEqual(["alpha", "beta"]);
    expect(state.announced.get("beta")).toBe(second.payload.digests[0]);
  });

  it("drops names a later delta retires", () => {
    const messages: Message[] = [];
    push(messages, buildSkillListingAnnouncement(null, [skill("alpha", "a"), skill("beta", "b")]));
    push(
      messages,
      buildSkillListingAnnouncement(collectSkillListingState(messages), [
        skill("alpha", "a"),
      ]),
    );

    const state = collectSkillListingState(messages)!;
    expect([...state.announced.keys()]).toEqual(["alpha"]);
  });

  it("ignores rendered prose quoted in ordinary conversation", () => {
    const quoted = plainMessage(
      'A listing starts with a system-reminder like <system-reminder>\n{"h":"deadbeefcafe"}\n</system-reminder>',
    );

    // Prose about an announcement is not a statement about the skill set;
    // counting it would suppress the real listing.
    expect(collectSkillListingState([quoted])).toBeNull();
  });

  it("ignores an attachment whose payload cannot be parsed", () => {
    expect(
      collectSkillListingState([brokenMetaMessage({ h: "deadbeefcafe" })]),
    ).toBeNull();
    expect(
      collectSkillListingState([brokenMetaMessage({ hash: 42 })]),
    ).toBeNull();
  });

  it("ignores attachments in non-meta messages", () => {
    const draft = buildSkillListingAnnouncement(null, [skill("alpha", "a")])!;
    const nonMeta: Message = {
      ...metaMessage(draft),
      isMeta: false,
      role: "assistant",
    };
    expect(collectSkillListingState([nonMeta])).toBeNull();
  });

  it("returns null after compaction removes the attachment history", () => {
    const draft = buildSkillListingAnnouncement(null, [skill("alpha", "a")])!;
    const compacted: Message = {
      id: "compact",
      role: "assistant",
      timestamp: "2026-10-01T00:00:00.000Z",
      blocks: [{ type: "compact", content: "Summary" }],
    };

    expect(collectSkillListingState([metaMessage(draft)])).not.toBeNull();
    expect(collectSkillListingState([compacted])).toBeNull();
  });

  it("folds a pre-delta { hash, body } listing as an unknown full announcement", () => {
    const legacy = {
      hash: "deadbeef0000",
      body: "Skills available for use with the Skill tool (name: when to use it):\n- alpha: a",
    };
    const state = collectSkillListingState([brokenMetaMessage(legacy)])!;

    expect(state).not.toBeNull();
    // Membership is unknown, so the next turn re-announces the full list.
    expect(state.announced.size).toBe(0);
    expect(state.isEmpty).toBe(false);
  });
});

describe("buildSkillListingAnnouncement", () => {
  it("stays silent when there is nothing to list and nothing was ever listed", () => {
    // Most sessions listing no skills must not be told about a list they never saw.
    expect(buildSkillListingAnnouncement(null, [])).toBeNull();
  });

  it("announces the full list when nothing was announced yet", () => {
    const draft = buildSkillListingAnnouncement(null, [
      skill("alpha", "does letters"),
    ])!;

    expect(draft.kind).toBe("skill_listing");
    expect(draft.rendered).not.toContain("<!--");
    expect(bodyOf(draft.rendered)).toContain("- alpha: does letters");
    expect(draft.payload.body).toContain("- alpha: does letters");
    expect(draft.payload.isInitial).toBe(true);
    expect(draft.payload.names).toEqual(["alpha"]);
    expect(draft.payload.digests).toHaveLength(1);
    expect(draft.payload.removedNames).toEqual([]);
    expect(renderSkillListingPayload(draft.payload)).toBe(draft.rendered);
  });

  it("goes quiet once the same set is on record", () => {
    const skills = [skill("alpha", "a"), skill("beta", "b")];
    const first = buildSkillListingAnnouncement(null, skills);
    const state = collectSkillListingState([metaMessage(first!)]);

    expect(buildSkillListingAnnouncement(state, skills)).toBeNull();
  });

  it("appends only the added skill when a skill is added", () => {
    const messages: Message[] = [];
    push(messages, buildSkillListingAnnouncement(null, [skill("alpha", "a")]));
    const before = [...messages];

    const next = buildSkillListingAnnouncement(
      collectSkillListingState(messages),
      [skill("alpha", "a"), skill("beta", "b")],
    )!;

    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.names).toEqual(["beta"]);
    expect(next.payload.removedNames).toEqual([]);
    expect(bodyOf(next.rendered)).toContain("- beta: b");
    // The delta does not re-send what the model already has.
    expect(bodyOf(next.rendered)).not.toContain("- alpha");
    expect(next.rendered).toContain("not the full list");

    push(messages, next);
    expect(before.map((m) => JSON.stringify(m))).toEqual(
      messages.slice(0, before.length).map((m) => JSON.stringify(m)),
    );
    expect(
      buildSkillListingAnnouncement(collectSkillListingState(messages), [
        skill("alpha", "a"),
        skill("beta", "b"),
      ]),
    ).toBeNull();
  });

  it("re-announces only the skill whose description changed", () => {
    const messages: Message[] = [];
    push(messages, buildSkillListingAnnouncement(null, [skill("alpha", "old"), skill("beta", "b")]));

    const next = buildSkillListingAnnouncement(
      collectSkillListingState(messages),
      [skill("alpha", "new"), skill("beta", "b")],
    )!;

    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.names).toEqual(["alpha"]);
    expect(next.payload.removedNames).toEqual([]);
    expect(bodyOf(next.rendered)).toContain("- alpha: new");
    expect(next.rendered).not.toContain("beta");
  });

  it("treats a whitespace-only rewording as no change", () => {
    const draft = buildSkillListingAnnouncement(null, [
      skill("alpha", "line one\n  line two"),
    ])!;
    const state = collectSkillListingState([metaMessage(draft)]);

    expect(
      buildSkillListingAnnouncement(state, [skill("alpha", "line one line two")]),
    ).toBeNull();
  });

  it("names removed skills and does not re-send the survivors", () => {
    const messages: Message[] = [];
    push(messages, buildSkillListingAnnouncement(null, [skill("alpha", "a"), skill("beta", "b"), skill("gamma", "g")]));

    const next = buildSkillListingAnnouncement(
      collectSkillListingState(messages),
      [skill("alpha", "a"), skill("gamma", "g")],
    )!;

    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.names).toEqual([]);
    expect(next.payload.removedNames).toEqual(["beta"]);
    expect(bodyOf(next.rendered)).toBe(
      ["Skills no longer available:", "- beta"].join("\n"),
    );
  });

  it("accumulates across turns: A -> B -> C, then silent", () => {
    const messages: Message[] = [];
    const a = skill("alpha", "a");
    const b = skill("beta", "b");
    const c = skill("gamma", "g");

    push(messages, buildSkillListingAnnouncement(null, [a]));
    const addB = buildSkillListingAnnouncement(
      collectSkillListingState(messages),
      [a, b],
    )!;
    expect(addB.payload.names).toEqual(["beta"]);
    push(messages, addB);

    const addC = buildSkillListingAnnouncement(
      collectSkillListingState(messages),
      [a, b, c],
    )!;
    expect(addC.payload.names).toEqual(["gamma"]);
    expect(addC.payload.isInitial).toBe(false);
    push(messages, addC);

    const state = collectSkillListingState(messages)!;
    expect([...state.announced.keys()].sort()).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(buildSkillListingAnnouncement(state, [a, b, c])).toBeNull();
  });

  it("corrects an earlier list once it becomes empty", () => {
    const first = buildSkillListingAnnouncement(null, [skill("alpha", "a")]);
    const state = collectSkillListingState([metaMessage(first!)]);

    const correction = buildSkillListingAnnouncement(state, [])!;

    expect(correction.rendered).toContain("No skills are currently available");
    expect(correction.rendered).toContain("no longer current");
    expect(correction.payload.body).toContain("No skills are currently available");
    expect(correction.payload.listEmpty).toBe(true);
    expect(correction.payload.removedNames).toEqual(["alpha"]);
  });

  it("says the list is empty only once", () => {
    const first = buildSkillListingAnnouncement(null, [skill("alpha", "a")])!;
    const correction = buildSkillListingAnnouncement(
      collectSkillListingState([metaMessage(first)]),
      [],
    )!;
    const afterCorrection = collectSkillListingState([
      metaMessage(first, "m1"),
      metaMessage(correction, "m2"),
    ]);

    expect(afterCorrection).not.toBeNull();
    expect(afterCorrection!.isEmpty).toBe(true);
    expect(buildSkillListingAnnouncement(afterCorrection, [])).toBeNull();
  });

  it("re-announces the full list after the correction", () => {
    const first = buildSkillListingAnnouncement(null, [skill("alpha", "a")])!;
    const correction = buildSkillListingAnnouncement(
      collectSkillListingState([metaMessage(first)]),
      [],
    )!;
    const state = collectSkillListingState([metaMessage(correction)]);

    const revived = buildSkillListingAnnouncement(state, [skill("alpha", "a")])!;
    // The empty note is not a list, so the next one has to be the full list.
    expect(revived.payload.isInitial).toBe(true);
    expect(revived.rendered).toContain("- alpha: a");
  });

  it("re-announces a delta after a rewind dropped it from history", () => {
    const messages: Message[] = [];
    const a = skill("alpha", "a");
    const b = skill("beta", "b");
    const initial = buildSkillListingAnnouncement(null, [a])!;
    push(messages, initial);
    push(
      messages,
      buildSkillListingAnnouncement(collectSkillListingState(messages), [a, b]),
    );

    // Rewind back to just after the initial listing: the delta is gone from
    // history, so the model is once again holding only the initial set.
    const rewound = collectSkillListingState([metaMessage(initial)])!;
    const again = buildSkillListingAnnouncement(rewound, [a, b])!;

    expect(again.payload.isInitial).toBe(false);
    expect(again.payload.names).toEqual(["beta"]);
    expect(again.rendered).toContain("- beta: b");
  });

  it("announces the full list again when the history lost the attachment", () => {
    const skills = [skill("alpha", "a")];
    const first = buildSkillListingAnnouncement(null, skills);
    expect(
      buildSkillListingAnnouncement(
        collectSkillListingState([metaMessage(first!)]),
        skills,
      ),
    ).toBeNull();

    // Compaction or a rewind: nothing left to compare against. A duplicate beats
    // a loss — the model would otherwise act on a list that no longer exists.
    const revived = buildSkillListingAnnouncement(null, skills)!;
    expect(revived.payload.isInitial).toBe(true);
    expect(revived.rendered).toContain("- alpha: a");
  });

  it("honours the budget it is given for the full list", () => {
    const long = "y".repeat(500);
    const draft = buildSkillListingAnnouncement(
      null,
      [skill("alpha", long), skill("bravo", long), skill("zulu", long)],
      80,
    )!;

    expect(draft.rendered).toContain("skills not listed");
    expect(draft.payload.body.length).toBeLessThan(400);
  });

  it("does not treat budget compression of unchanged skills as a change", () => {
    // Just below the full rendering size, every non-builtin description gets
    // compressed. Adding one more skill moves that shared compression again;
    // the delta must still name only the skill that was actually added.
    const long = "x".repeat(200);
    const skills = [
      skill("alpha", long),
      skill("bravo", long),
      skill("zulu", long, "builtin"),
    ];
    const budget = formatSkillsWithinBudget(skills, 10_000).body.length - 1;
    const messages: Message[] = [];

    const first = buildSkillListingAnnouncement(null, skills, budget)!;
    expect(first.rendered).toContain("…");
    push(messages, first);

    const state = collectSkillListingState(messages)!;
    for (let turn = 0; turn < 3; turn++) {
      expect(buildSkillListingAnnouncement(state, skills, budget)).toBeNull();
    }

    const added = skill("charlie", "does charlie things");
    const next = buildSkillListingAnnouncement(state, [...skills, added], budget)!;
    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.names).toEqual(["charlie"]);
    expect(bodyOf(next.rendered)).toContain("- charlie: does charlie things");
    expect(next.payload.body).not.toContain("- alpha");
    expect(next.payload.body).not.toContain("- bravo");

    push(messages, next);
    expect(
      buildSkillListingAnnouncement(
        collectSkillListingState(messages),
        [...skills, added],
        budget,
      ),
    ).toBeNull();
  });

  it("does not treat budget compression when a skill is removed as a change", () => {
    const long = "x".repeat(200);
    const skills = [
      skill("alpha", long),
      skill("bravo", long),
      skill("zulu", long, "builtin"),
    ];
    const budget = formatSkillsWithinBudget(skills, 10_000).body.length - 1;
    const messages: Message[] = [];
    push(messages, buildSkillListingAnnouncement(null, skills, budget));

    const survivors = [skills[0], skills[2]];
    const next = buildSkillListingAnnouncement(
      collectSkillListingState(messages),
      survivors,
      budget,
    )!;

    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.names).toEqual([]);
    expect(next.payload.removedNames).toEqual(["bravo"]);
    expect(bodyOf(next.rendered)).toBe(
      ["Skills no longer available:", "- bravo"].join("\n"),
    );
  });

  it("records skills the budget omitted so they are not re-announced every turn", () => {
    const skills = Array.from({ length: 40 }, (_, index) =>
      skill("skill-" + String(index).padStart(2, "0"), "d"),
    );
    const budget = 400;
    const messages: Message[] = [];

    const first = buildSkillListingAnnouncement(null, skills, budget)!;
    expect(first.rendered).toContain("more skills not listed");
    expect(first.payload.names).toHaveLength(40);
    push(messages, first);

    const state = collectSkillListingState(messages)!;
    expect(state.announced.size).toBe(40);
    expect(buildSkillListingAnnouncement(state, skills, budget)).toBeNull();

    // A skill that the full listing had omitted still moves the digest when its
    // description changes, and the delta is small enough to show it.
    const changed = skills.map((entry) =>
      entry.name === "skill-39" ? skill(entry.name, "changed") : entry,
    );
    const next = buildSkillListingAnnouncement(state, changed, budget)!;
    expect(next.payload.names).toEqual(["skill-39"]);
    expect(next.payload.body).toContain("- skill-39: changed");
  });

  it("detects a description change past the per-entry display cap", () => {
    const base = "x".repeat(300);
    const first = buildSkillListingAnnouncement(null, [
      skill("alpha", base + "one"),
    ])!;
    const state = collectSkillListingState([metaMessage(first)]);

    // The rendered line is truncated at 250 chars, but the digest is over the
    // full canonical line, so a real edit still announces.
    const next = buildSkillListingAnnouncement(state, [
      skill("alpha", base + "two"),
    ])!;
    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.names).toEqual(["alpha"]);
    expect(next.rendered).toContain("- alpha: " + "x".repeat(249) + "…");
  });

  it("renderer fallback returns null for an empty body", () => {
    expect(renderSkillListingPayload({ hash: "abc", body: "" })).toBeNull();
    expect(renderSkillListingPayload(null)).toBeNull();
  });
});
