import { describe, it, expect } from "vitest";
import {
  buildReplCatalogAnnouncement,
  collectReplCatalogState,
  renderPoolNote,
  renderReplCatalogPayload,
  type ReplCatalogPayload,
} from "@core/repl/catalogAnnouncement.js";
import { renderToolSignature } from "@core/repl/catalog.js";
import type { ReplPoolEntry } from "@core/repl/catalog.js";
import type { Message } from "@core/types/messaging.js";
import { createAttachmentBlock } from "@core/utils/attachmentBlocks.js";

/** A tier-1 entry: pooled, flagged core by the deferral judgment, with a schema. */
function core(
  name: string,
  description: string,
  schema?: Record<string, unknown>,
): ReplPoolEntry {
  return { name, tier: "core", description, inputSchema: schema };
}

/** A tier-2 entry: pooled, name only. */
function named(name: string, description?: string): ReplPoolEntry {
  return { name, description };
}

/** Two names from one server, the shape a real pool mostly has. */
const ALPHA: ReplPoolEntry[] = [
  named("mcp__alpha__tool0"),
  named("mcp__alpha__tool1"),
];

interface CatalogDraft {
  kind: "repl_catalog";
  payload: ReplCatalogPayload;
  rendered: string;
}

function meta(draft: CatalogDraft, isMeta = true, id?: string): Message {
  return {
    id: id ?? draft.rendered.slice(0, 12),
    role: "user",
    timestamp: "2026-09-15T00:00:00.000Z",
    isMeta,
    blocks: [
      createAttachmentBlock(draft.kind, draft.payload, draft.rendered),
    ],
  };
}

function brokenMeta(payload: unknown, id = "broken"): Message {
  return {
    id,
    role: "user",
    timestamp: "2026-09-15T00:00:00.000Z",
    isMeta: true,
    blocks: [
      createAttachmentBlock("repl_catalog", payload, "<system-reminder>\n</system-reminder>"),
    ],
  };
}

function plain(content: string, id = "plain"): Message {
  return {
    id,
    role: "user",
    timestamp: "2026-09-15T00:00:00.000Z",
    blocks: [{ type: "text", content }],
  };
}

/** The announcement a session with no history receives for this pool. */
function announce(pool: readonly ReplPoolEntry[] | undefined): CatalogDraft | null {
  return buildReplCatalogAnnouncement(null, pool);
}

function bodyOf(rendered: string): string {
  const lines = rendered.split("\n");
  expect(lines[0]).toBe("<system-reminder>");
  expect(lines[lines.length - 1]).toBe("</system-reminder>");
  return lines.slice(1, -1).join("\n");
}

/** The three-tier body for one mixed pool, spelled out. */
const MIXED: ReplPoolEntry[] = [
  core("Read", "Read a file from disk.", {
    type: "object",
    properties: { file_path: { type: "string" } },
    required: ["file_path"],
  }),
  named("WebFetch", "Fetch a URL and extract its text as markdown."),
  ...ALPHA,
  named("mcp__beta__tool0"),
];

describe("renderPoolNote", () => {
  it("renders the three tiers: signatures, names, server names", () => {
    expect(renderPoolNote(MIXED)).toBe(
      [
        "Tools reachable inside a sandbox script as `tools.<name>` (no other tool name resolves; a tool this session declares outside this list is called as a tool, not from inside a script):",
        "```ts",
        "// Read a file from disk.",
        "tools.Read({",
        "  file_path: string,",
        "}): Promise<unknown>",
        "```",
        "Also callable as `tools.<name>(input)`; `describeTool(name)` returns the full shape: `WebFetch`.",
        'MCP tools: connected servers are `alpha`, `beta`. Find one with `searchTools("...")` and call it with the shape it returns.',
      ].join("\n"),
    );
  });

  it("renders tier 1 through the same renderer searchTools and describeTool use", () => {
    const entry = core("Bash", "Run a shell command.", {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    });
    const note = renderPoolNote([entry]);
    // Copyable, and the one renderer: a hand-written signature would drift on the
    // first schema change.
    expect(note).toContain(renderToolSignature(entry));
  });

  it("cuts a tier-1 description to one line, preferring a sentence end", () => {
    const sentence =
      "First sentence that carries real information about what this tool does with the file it is given.";
    const note = renderPoolNote([
      core("Read", `${sentence} ${"x".repeat(400)}`),
    ]);

    expect(note).toContain(`// ${sentence}\n`);
    expect(note).not.toContain("xxxx");
  });

  it("cuts a tier-1 description with no sentence end at a word, with an ellipsis", () => {
    const note = renderPoolNote([core("Read", "y".repeat(400))]);
    const comment = note.split("\n").find((line) => line.startsWith("// "))!;

    expect(comment.endsWith("…")).toBe(true);
    expect(comment.length).toBeLessThanOrEqual(123);
  });

  it("lists tier 2 by name only: no signature, no description, no headings", () => {
    const note = renderPoolNote([
      named("WebFetch", "Fetch a URL and extract its text as markdown."),
      named("TaskCreate", "Create a task."),
    ]);

    expect(note).toContain("`WebFetch`");
    expect(note).toContain("`TaskCreate`");
    // A description here would be a second, drifting spelling of what search
    // returns; the names are the whole of what tier 2 owes the model.
    expect(note).not.toContain("Fetch a URL");
    expect(note).not.toContain("Promise<");
    expect(note).not.toContain("```");
  });

  it("never lists an MCP tool name — only its servers", () => {
    const note = renderPoolNote(MIXED);

    for (const tool of MIXED.filter((entry) =>
      entry.name.startsWith("mcp__"),
    )) {
      expect(note).not.toContain(tool.name);
    }
    expect(note).not.toContain("mcp__");
    expect(note).toContain("`alpha`");
    expect(note).toContain("`beta`");
  });

  it("keeps the body the same length however many tools one server brings", () => {
    // The reason tier 3 is servers and not tools: a server with thirty tools must
    // not make the announcement thirty lines longer.
    const few = ALPHA;
    const many = Array.from({ length: 30 }, (_, index) =>
      named(`mcp__alpha__tool${index}`),
    );

    expect(renderPoolNote(many)).toBe(renderPoolNote(few));
  });

  it("caps the server list at 40 and says how many it left out", () => {
    const pool = Array.from({ length: 41 }, (_, index) =>
      named(`mcp__srv${String(index).padStart(2, "0")}__tool`),
    );
    const note = renderPoolNote(pool);

    expect(note).toContain("and 1 more");
    // The omission marker is the one number this body may carry.
    expect(note.split("\n").at(-1)).toMatch(/and 1 more/);
    expect(note).not.toContain("srv40");
    expect(note).toContain("srv39");
  });

  it("accepts bare names and puts them in tier 2", () => {
    // The channel that diffs the pool is keyed by name; a name has no schema, so a
    // signature cannot be rendered for it.
    expect(renderPoolNote(["WebFetch"])).toBe(
      [
        "Tools reachable inside a sandbox script as `tools.<name>` (no other tool name resolves; a tool this session declares outside this list is called as a tool, not from inside a script):",
        "Also callable as `tools.<name>(input)`; `describeTool(name)` returns the full shape: `WebFetch`.",
      ].join("\n"),
    );
  });

  it("carries no count, budget, character length, timestamp or connection state", () => {
    const note = renderPoolNote([
      core("Read", "Read a file from disk."),
      named("WebFetch"),
      ...ALPHA,
    ]);

    // Every digit in this body would be a measurement the model could reason about
    // instead of about the tools.
    expect(note).not.toMatch(/\d/);
    expect(note).not.toMatch(/budget|truncat|characters|limit/i);
  });

  it("is a function of the pool's names, not of the order they arrived in", () => {
    const reversed = [...MIXED].reverse();
    expect(renderPoolNote(reversed)).toBe(renderPoolNote(MIXED));
    expect(renderPoolNote(MIXED)).toBe(renderPoolNote(MIXED));
  });
});

describe("collectReplCatalogState", () => {
  it("takes the last announcement in the history, not the first", () => {
    const first = announce(ALPHA)!;
    const second = announce([named("mcp__beta__tool0")])!;

    const state = collectReplCatalogState([meta(first), meta(second)]);

    expect(state?.kind).toBe("full");
    expect(state?.body).toBe(renderPoolNote([named("mcp__beta__tool0")]));
  });

  it("reads the body straight from the payload, with no wrapper leaking into it", () => {
    const draft = announce(ALPHA)!;
    const state = collectReplCatalogState([meta(draft)]);

    expect(state?.body).toBe(renderPoolNote(ALPHA));
    expect(draft.rendered).toContain("<system-reminder>");
    expect(bodyOf(draft.rendered)).toBe(renderPoolNote(ALPHA));
    expect(renderReplCatalogPayload(draft.payload)).toBe(draft.rendered);
  });

  it("reports no announcement for a history that has none", () => {
    expect(collectReplCatalogState([])).toBeNull();
    expect(collectReplCatalogState([plain("hello")])).toBeNull();
  });

  it("ignores an attachment that is not in a meta message", () => {
    // A reply explaining the mechanism quotes text verbatim. Reading it as state
    // would invent an announcement, and the invented state misleads every later turn.
    expect(collectReplCatalogState([meta(announce(ALPHA)!, false)])).toBeNull();
  });

  it("returns null when the newest attachment payload is unreadable", () => {
    const good = announce(ALPHA)!;

    const state = collectReplCatalogState([
      meta(good),
      brokenMeta({ kind: "sideways", body: "x" }),
      brokenMeta({ kind: "full" }),
    ]);

    // The newest payload is unreadable: stopping there degrades to a full
    // re-announcement instead of trusting an older snapshot.
    expect(state).toBeNull();
  });

  it("ignores an older-format marker in plain text", () => {
    const legacy =
      '<system-reminder>\n<!-- exec-catalog {"k":"delta"} -->\n</system-reminder>';
    expect(collectReplCatalogState([plain(legacy)])).toBeNull();
  });
});

describe("buildReplCatalogAnnouncement", () => {
  it("announces the pool for a session that has announced nothing", () => {
    const draft = announce(ALPHA)!;

    expect(draft.kind).toBe("repl_catalog");
    expect(draft.payload.kind).toBe("full");
    // Nothing but the body rides in the payload: whatever else it carried would
    // be text the model reads on every turn.
    expect(draft.payload.body).toBe(renderPoolNote(ALPHA));
    expect(draft.rendered).not.toContain("<!--");
    expect(draft.rendered).toContain("`alpha`");
  });

  it("stays silent for a closed channel it has never announced", () => {
    // Most sessions have no `REPL` at all. A closing notice there would announce the
    // disappearance of a channel the model never saw — and "nothing to read" is not
    // "observed absence".
    expect(announce(undefined)).toBeNull();
    expect(announce([])).toBeNull();
  });

  it("stays silent while the pool is unchanged", () => {
    const first = announce(MIXED)!;
    const state = collectReplCatalogState([meta(first)]);

    expect(buildReplCatalogAnnouncement(state, MIXED)).toBeNull();
    // The same tools in a different order are the same pool: the comparison runs
    // on the sorted body, so nothing about arrival order can leak into it.
    expect(
      buildReplCatalogAnnouncement(state, [...MIXED].reverse()),
    ).toBeNull();
  });

  it("re-announces in full when a tool, a tier or a server appears or goes away", () => {
    const first = announce(MIXED)!;
    const state = collectReplCatalogState([meta(first)]);

    const added = buildReplCatalogAnnouncement(state, [
      ...MIXED,
      named("TaskCreate"),
    ])!;
    expect(added.payload.kind).toBe("full");
    expect(added.rendered).toContain("`TaskCreate`");

    const gone = buildReplCatalogAnnouncement(state, [
      core("Read", "Read a file from disk."),
      ...ALPHA,
    ])!;
    expect(gone.rendered).not.toContain("WebFetch");

    // A tool leaving the core tier re-renders as a name, and the body moves.
    const demoted = buildReplCatalogAnnouncement(state, [
      named("Read", "Read a file from disk."),
      ...MIXED.slice(1),
    ])!;
    expect(demoted.rendered).not.toContain("tools.Read(");
    expect(demoted.rendered).toContain("`Read`");
  });

  it("says the list no longer applies when the channel closes, once", () => {
    const first = announce(ALPHA)!;
    const state = collectReplCatalogState([meta(first)]);

    const removed = buildReplCatalogAnnouncement(state, undefined)!;
    expect(removed.rendered).toContain("no longer available");
    // Only the kind and body: a closed channel has no list to compare, which is
    // also why re-opening always re-announces in full.
    expect(removed.payload.kind).toBe("removed");
    expect(renderReplCatalogPayload(removed.payload)).toBe(removed.rendered);

    // The history's last word is already "there is no channel": saying it again every
    // turn would be noise.
    expect(
      buildReplCatalogAnnouncement(
        collectReplCatalogState([meta(first), meta(removed)]),
        undefined,
      ),
    ).toBeNull();
  });

  it("treats an emptied pool as a closed channel", () => {
    // An empty pool means no `REPL` declaration either, so the calling form is gone
    // exactly as it is when the switch is flipped off.
    const first = announce(ALPHA)!;
    const state = collectReplCatalogState([meta(first)]);

    const removed = buildReplCatalogAnnouncement(state, [])!;
    expect(removed.rendered).toContain("no longer available");
    expect(removed.payload.kind).toBe("removed");
  });

  it("re-announces in full when the channel re-opens unchanged", () => {
    // Not compared by body: a closed channel has no list to compare, so going by
    // content would leave the session mute forever after a switch off and back on.
    const first = announce(ALPHA)!;
    const removed = buildReplCatalogAnnouncement(
      collectReplCatalogState([meta(first)]),
      undefined,
    )!;

    const draft = buildReplCatalogAnnouncement(
      collectReplCatalogState([meta(first), meta(removed)]),
      ALPHA,
    )!;

    expect(draft.payload.kind).toBe("full");
    expect(draft.rendered).toContain("`alpha`");
  });

  it("re-announces the full list once the history it was compared against is gone", () => {
    // Compaction removes the announcement but leaves the pool untouched. There is
    // nothing left for the model to have read, so "unchanged" is not knowable — and a
    // duplicate is better than a loss.
    const first = announce(ALPHA)!;
    expect(collectReplCatalogState([meta(first)])).not.toBeNull();
    const compacted: Message = {
      id: "compact",
      role: "assistant",
      timestamp: "2026-09-15T00:00:00.000Z",
      blocks: [{ type: "compact", content: "compacted away" }],
    };
    expect(collectReplCatalogState([meta(first)])).not.toBeNull();
    expect(collectReplCatalogState([compacted])).toBeNull();

    expect(announce(ALPHA)!.rendered).toContain("`alpha`");
  });

  it("announces the same pool byte-for-byte, so a session can tell it did not move", () => {
    expect(announce(MIXED)!.rendered).toBe(announce(MIXED)!.rendered);
    expect(announce(MIXED)!.payload).toEqual(announce(MIXED)!.payload);
  });

  it("renderer fallback returns null for malformed payloads", () => {
    expect(renderReplCatalogPayload(null)).toBeNull();
    expect(renderReplCatalogPayload({ kind: "full" })).toBeNull();
    expect(renderReplCatalogPayload({ kind: "sideways", body: "x" })).toBeNull();
  });
});
