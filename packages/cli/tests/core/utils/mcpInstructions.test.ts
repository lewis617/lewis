import { describe, it, expect } from "vitest";
import {
  MCP_INSTRUCTIONS_MAX_CHARS,
  buildMcpInstructionsAnnouncement,
  collectAnnouncedServers,
  renderMcpInstructionsPayload,
  truncateMcpInstructions,
  type McpInstructionsDelta,
} from "@core/utils/mcpInstructions.js";
import { createAttachmentBlock } from "@core/utils/attachmentBlocks.js";
import type { Message } from "@core/types/messaging.js";

// The announcement is the only channel a server's own usage notes travel through: once per server, appended as a persisted meta attachment,
// never rewritten afterwards. The history scan is what makes "once" true, so the
// fold of added/removed names is the contract worth pinning down here.

function noteMessage(
  draft: { kind: "mcp_instructions"; payload: McpInstructionsDelta; rendered: string },
  id = "m1",
): Message {
  return {
    id,
    role: "user",
    timestamp: "2026-09-15T00:00:00.000Z",
    isMeta: true,
    blocks: [
      createAttachmentBlock(draft.kind, draft.payload, draft.rendered),
    ],
  };
}

/** A message the scanner did not write: prose that happens to quote the rendered note. */
function quotingMessage(
  content: string,
  role: Message["role"] = "assistant",
): Message {
  return {
    id: "m-quote",
    role,
    timestamp: "2026-09-15T00:00:00.000Z",
    blocks: [{ type: "text", content }],
  };
}

function brokenAttachmentMessage(payload: unknown): Message {
  return {
    id: "m-broken",
    role: "user",
    timestamp: "2026-09-15T00:00:00.000Z",
    isMeta: true,
    blocks: [
      createAttachmentBlock(
        "mcp_instructions",
        payload,
        "<system-reminder>\nbroken\n</system-reminder>",
      ),
    ],
  };
}

function reminderBody(rendered: string): string {
  const lines = rendered.split("\n");
  expect(lines[0]).toBe("<system-reminder>");
  expect(lines[lines.length - 1]).toBe("</system-reminder>");
  return lines.slice(1, -1).join("\n");
}

describe("truncateMcpInstructions", () => {
  it("passes through notes that fit, including exactly at the cap", () => {
    expect(truncateMcpInstructions(undefined)).toBeUndefined();
    expect(truncateMcpInstructions("short")).toBe("short");
    const exact = "x".repeat(MCP_INSTRUCTIONS_MAX_CHARS);
    expect(truncateMcpInstructions(exact)).toBe(exact);
  });

  it("cuts a longer note to the cap and says so", () => {
    const truncated = truncateMcpInstructions(
      "y".repeat(MCP_INSTRUCTIONS_MAX_CHARS + 100),
    );

    expect(truncated?.startsWith("y".repeat(MCP_INSTRUCTIONS_MAX_CHARS))).toBe(
      true,
    );
    expect(truncated?.slice(MCP_INSTRUCTIONS_MAX_CHARS)).toBe("… [truncated]");
  });
});

describe("buildMcpInstructionsAnnouncement", () => {
  it("says nothing when no server appeared or went away", () => {
    expect(buildMcpInstructionsAnnouncement({ added: [], removed: [] })).toBe(
      null,
    );
  });

  it("announces new servers with their notes verbatim, per server", () => {
    const draft = buildMcpInstructionsAnnouncement({
      added: [
        { name: "guide", instructions: "Use lookup before mutate." },
        {
          name: "tavily",
          instructions: "Rate limit: 20 requests per minute.\n\nCrawl first.",
        },
      ],
      removed: [],
    })!;

    expect(draft.kind).toBe("mcp_instructions");
    expect(draft.payload).toEqual({
      added: [
        { name: "guide", instructions: "Use lookup before mutate." },
        {
          name: "tavily",
          instructions: "Rate limit: 20 requests per minute.\n\nCrawl first.",
        },
      ],
      removed: [],
    });
    expect(draft.rendered).not.toContain("<!--");
    expect(reminderBody(draft.rendered)).toBe(
      [
        "The following MCP servers have provided instructions for how to use their tools and resources:",
        "",
        "<mcp_instructions>",
        '  <server name="guide">',
        "    Use lookup before mutate.",
        "  </server>",
        '  <server name="tavily">',
        "    Rate limit: 20 requests per minute.",
        // A blank line keeps its indent, exactly like opencode's rendering.
        "    ",
        "    Crawl first.",
        "  </server>",
        "</mcp_instructions>",
      ].join("\n"),
    );
    expect(renderMcpInstructionsPayload(draft.payload)).toBe(draft.rendered);
  });

  it("announces a departed server without repeating its notes", () => {
    const draft = buildMcpInstructionsAnnouncement({
      added: [],
      removed: ["gone"],
    })!;

    expect(reminderBody(draft.rendered)).toBe(
      [
        "The following MCP servers have disconnected. Their instructions above no longer apply:",
        "gone",
      ].join("\n"),
    );
    expect(draft.rendered).not.toContain("<mcp_instructions>");
    expect(draft.payload.removed).toEqual(["gone"]);
  });
});

describe("collectAnnouncedServers", () => {
  it("reads back the servers an announcement covered", () => {
    const draft = buildMcpInstructionsAnnouncement({
      added: [
        { name: "guide", instructions: "Use lookup." },
        { name: "tavily", instructions: "Crawl first." },
      ],
      removed: [],
    })!;

    expect(collectAnnouncedServers([noteMessage(draft)])).toEqual(
      new Set(["guide", "tavily"]),
    );
  });

  it("forgets a server that was announced and later went away, so a reconnect announces it again", () => {
    const arrived = noteMessage(
      buildMcpInstructionsAnnouncement({
        added: [{ name: "guide", instructions: "Use lookup." }],
        removed: [],
      })!,
      "arrived",
    );
    const departed = noteMessage(
      buildMcpInstructionsAnnouncement({ added: [], removed: ["guide"] })!,
      "departed",
    );

    expect(collectAnnouncedServers([arrived, departed])).toEqual(new Set());
    // Reconnecting after a departure is a new announcement: the first one no
    // longer describes anything in context.
    expect(
      collectAnnouncedServers([
        arrived,
        departed,
        noteMessage(
          buildMcpInstructionsAnnouncement({
            added: [{ name: "guide", instructions: "Use lookup." }],
            removed: [],
          })!,
          "again",
        ),
      ]),
    ).toEqual(new Set(["guide"]));
  });

  it("rebuilds after compaction drops the attachment history", () => {
    const draft = buildMcpInstructionsAnnouncement({
      added: [{ name: "guide", instructions: "Use lookup." }],
      removed: [],
    })!;
    const compacted: Message = {
      id: "compact",
      role: "assistant",
      timestamp: "2026-09-15T00:00:00.000Z",
      blocks: [{ type: "compact", content: "Summary" }],
    };

    expect(collectAnnouncedServers([noteMessage(draft)])).toEqual(
      new Set(["guide"]),
    );
    expect(collectAnnouncedServers([compacted])).toEqual(new Set());
    // The server is announced again rather than lost.
    expect(
      buildMcpInstructionsAnnouncement({
        added: [{ name: "guide", instructions: "Use lookup." }],
        removed: [],
      }),
    ).not.toBeNull();
  });

  it("ignores rendered prose, so text alone never counts as an announcement", () => {
    const draft = buildMcpInstructionsAnnouncement({
      added: [{ name: "guide", instructions: "Use lookup." }],
      removed: [],
    })!;

    expect(collectAnnouncedServers([quotingMessage(draft.rendered)])).toEqual(
      new Set(),
    );
  });

  it("ignores an attachment quoted in a message the scanner did not write", () => {
    // Explaining this mechanism means quoting the rendered message verbatim, and
    // a hook can echo one too. Neither is a statement about which servers are
    // connected, so reading them as state invents announcements (and, worse,
    // departures).
    const quoted = buildMcpInstructionsAnnouncement({
      added: [{ name: "guide", instructions: "Use lookup." }],
      removed: [],
    })!;

    expect(collectAnnouncedServers([quotingMessage(quoted.rendered)])).toEqual(
      new Set(),
    );
    expect(
      collectAnnouncedServers([quotingMessage(quoted.rendered, "user")]),
    ).toEqual(new Set());
  });

  it("ignores a payload it cannot read instead of failing the turn", () => {
    expect(
      collectAnnouncedServers([
        brokenAttachmentMessage({ added: "not-an-array", removed: [] }),
        noteMessage(
          buildMcpInstructionsAnnouncement({
            added: [{ name: "guide", instructions: "Use lookup." }],
            removed: [],
          })!,
          "valid",
        ),
      ]),
    ).toEqual(new Set(["guide"]));
  });

  it("renderer fallback returns null for malformed or empty payloads", () => {
    expect(renderMcpInstructionsPayload(null)).toBeNull();
    expect(renderMcpInstructionsPayload({ added: [], removed: [] })).toBeNull();
    expect(
      renderMcpInstructionsPayload({ added: [{ name: "x" }], removed: [] }),
    ).toBeNull();
  });
});
