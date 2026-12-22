import { describe, it, expect } from "vitest";
import type { Message } from "@core/types/messaging.js";
import type { SubagentConfiguration } from "@core/utils/subagentParser.js";
import {
  DEFAULT_AGENT_LISTING_CHAR_BUDGET,
  buildAgentListingAnnouncement,
  collectAgentListingState,
  formatAgentLine,
  formatAgentsWithinBudget,
  renderAgentListingPayload,
  type AgentListingPayload,
} from "@core/utils/agentListing.js";
import { createAttachmentBlock } from "@core/utils/attachmentBlocks.js";

/**
 * 子代理清单的标记/哈希协议。
 *
 * 钉的是三件事：清单正文是集合的纯函数（排序稳定、哈希可比）、不发无用清单
 * （同哈希沉默、压缩后可重发）、以及工具池随行不丢（否则两个 reach 不同的
 * 子代理在清单里长得一样，模型选不出来）。
 */

function agent(
  name: string,
  description = `${name} does things`,
  scope: SubagentConfiguration["scope"] = "project",
): SubagentConfiguration {
  return {
    name,
    description,
    systemPrompt: "…",
    filePath: `/agents/${name}.md`,
    scope,
    priority: 0,
  };
}

interface ListingDraft {
  kind: "agent_listing";
  payload: AgentListingPayload;
  rendered: string;
}

/** A meta message carrying the attachment draft, i.e. what the announcement writes. */
function metaMessage(draft: ListingDraft, id = "m"): Message {
  return {
    id,
    role: "user",
    timestamp: "2026-10-01T00:00:00.000Z",
    isMeta: true,
    blocks: [
      createAttachmentBlock(draft.kind, draft.payload, draft.rendered),
    ],
  };
}

function brokenMetaMessage(payload: unknown, id = "m"): Message {
  return {
    id,
    role: "user",
    timestamp: "2026-10-01T00:00:00.000Z",
    isMeta: true,
    blocks: [
      createAttachmentBlock("agent_listing", payload, "<system-reminder>\n</system-reminder>"),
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

describe("formatAgentLine", () => {
  it("带工具池与隔离标记，未声明工具时写 *", () => {
    expect(formatAgentLine(agent("Explore"))).toBe(
      "- Explore: Explore does things (Tools: *)",
    );
    expect(formatAgentLine({ ...agent("Plan"), tools: ["Read", "Grep"] })).toBe(
      "- Plan: Plan does things (Tools: Read, Grep)",
    );
    expect(
      formatAgentLine({ ...agent("Coder"), disallowedTools: ["Agent"] }),
    ).toBe("- Coder: Coder does things (Tools: All except Agent)");
    expect(formatAgentLine({ ...agent("Wt"), isolation: "worktree" })).toBe(
      "- Wt: Wt does things (Tools: *) (isolation: worktree)",
    );
  });
});

describe("formatAgentsWithinBudget", () => {
  it("按名字排序，正文是集合的纯函数", () => {
    const a = formatAgentsWithinBudget([agent("b"), agent("a")]);
    const b = formatAgentsWithinBudget([agent("a"), agent("b")]);
    expect(a.body).toBe(b.body);
    expect(a.body.indexOf("- a:")).toBeLessThan(a.body.indexOf("- b:"));
  });

  it("描述一律裁到 250 字，内置也不例外", () => {
    // 清单只负责发现，子代理正文在派发时才加载；超长描述只会撑大首轮
    // cache_creation，不一定提高命中率（与 CC 的 MAX_LISTING_DESC_CHARS 一致）。
    const long = "x".repeat(5_000);
    const { body } = formatAgentsWithinBudget([
      agent("custom", long),
      agent("builtin", long, "builtin"),
    ]);
    expect(body).not.toContain(long);
    expect(body).toContain(`- custom: ${"x".repeat(249)}… (Tools: *)`);
    expect(body).toContain(`- builtin: ${"x".repeat(249)}… (Tools: *)`);
  });

  it("超预算时非内置按剩余预算等分，内置保留描述", () => {
    // 40 条自定义子代理、描述各 400 字：全量（已按 250 封顶）装不下，等分后
    // 每条仍有上百字，而不是过去那个固定 80 的悬崖。
    const skills = Array.from({ length: 40 }, (_, i) =>
      agent(`custom-${String(i).padStart(2, "0")}`, "x".repeat(400)),
    );
    const { body, omitted } = formatAgentsWithinBudget(
      skills,
      DEFAULT_AGENT_LISTING_CHAR_BUDGET,
    );

    expect(omitted).toBe(0);
    expect(body.length).toBeLessThanOrEqual(DEFAULT_AGENT_LISTING_CHAR_BUDGET);
    for (const skill of skills) {
      const line = body
        .split("\n")
        .find((candidate) => candidate.startsWith(`- ${skill.name}: `));
      const description = line!.slice(`- ${skill.name}: `.length);
      expect(description.length).toBeGreaterThan(80);
      expect(description.endsWith("… (Tools: *)")).toBe(true);
    }
  });

  it("仍超预算时退化为「名字 + 工具池」，不丢工具池", () => {
    const { body } = formatAgentsWithinBudget(
      [agent("a", "y".repeat(500), "builtin")],
      200,
    );
    expect(body).toContain("- a (Tools: *)");
  });

  it("极端情况下丢尾部并明确告知余量", () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      agent(`agent-${String(i).padStart(2, "0")}`, "z".repeat(80), "builtin"),
    );
    const { body, omitted } = formatAgentsWithinBudget(many, 600);
    expect(omitted).toBeGreaterThan(0);
    expect(body).toContain(`- (${omitted} more subagents not listed)`);
  });
});

describe("buildAgentListingAnnouncement", () => {
  it("首次下发全量并写进 attachment payload", () => {
    const draft = buildAgentListingAnnouncement(null, [agent("a"), agent("b")])!;
    expect(draft).toBeTruthy();
    expect(draft.kind).toBe("agent_listing");
    expect(draft.rendered).not.toContain("<!--");
    expect(bodyOf(draft.rendered)).toContain("- a: a does things");
    expect(draft.payload.body).toContain("- a: a does things");
    expect(renderAgentListingPayload(draft.payload)).toBe(draft.rendered);
  });

  it("集合没变时沉默", () => {
    const first = buildAgentListingAnnouncement(null, [agent("a")])!;
    const last = collectAgentListingState([metaMessage(first)]);
    expect(buildAgentListingAnnouncement(last, [agent("a")])).toBeNull();
  });

  it("集合变化后重发全量（不是增量）", () => {
    const first = buildAgentListingAnnouncement(null, [agent("a")])!;
    const last = collectAgentListingState([metaMessage(first)]);
    const next = buildAgentListingAnnouncement(last, [agent("a"), agent("b")])!;
    expect(next.rendered).toContain("- a:");
    expect(next.rendered).toContain("- b:");
    expect(next.rendered).not.toContain("new");
  });

  it("没有子代理且从没下发过 → 沉默；下发过 → 说明旧清单失效", () => {
    expect(buildAgentListingAnnouncement(null, [])).toBeNull();

    const first = buildAgentListingAnnouncement(null, [agent("a")])!;
    const last = collectAgentListingState([metaMessage(first)]);
    const empty = buildAgentListingAnnouncement(last, [])!;
    expect(empty.rendered).toContain("No subagents are currently available");
    // 再问一次就不再重复。
    const emptyMarker = collectAgentListingState([metaMessage(empty)]);
    expect(buildAgentListingAnnouncement(emptyMarker, [])).toBeNull();
  });

  it("压缩把 attachment 带走后退化成重新下发全量", () => {
    // 历史里只剩普通消息：等价于「没发过」。
    const last = collectAgentListingState([plainMessage("hello")]);
    expect(last).toBeNull();
    expect(buildAgentListingAnnouncement(last, [agent("a")])).toBeTruthy();

    const first = buildAgentListingAnnouncement(null, [agent("a")])!;
    const compacted: Message = {
      id: "compact",
      role: "assistant",
      timestamp: "2026-10-01T00:00:00.000Z",
      blocks: [{ type: "compact", content: "Summary" }],
    };
    expect(collectAgentListingState([metaMessage(first)])).not.toBeNull();
    expect(collectAgentListingState([compacted])).toBeNull();
  });

  it("只认元消息里的 attachment，正文里引用的文字不算", () => {
    const draft = buildAgentListingAnnouncement(null, [agent("a")])!;
    expect(
      collectAgentListingState([plainMessage(draft.rendered)]),
    ).toBeNull();
    expect(collectAgentListingState([brokenMetaMessage({ h: "deadbeef0000" })])).toBeNull();
  });

  it("renderer fallback returns null for malformed payloads", () => {
    expect(renderAgentListingPayload({ hash: "abc", body: "" })).toBeNull();
    expect(renderAgentListingPayload(null)).toBeNull();
  });
});
