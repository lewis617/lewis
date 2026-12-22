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
 * 子代理清单的增量协议。
 *
 * 钉的是三件事：清单正文是集合的纯函数（排序稳定、摘要不受预算影响）、只发
 * 差异（新增 / 内容变化 / 移除，无变化沉默、压缩后可重发）、以及工具池随行
 * 不丢（否则两个 reach 不同的子代理在清单里长得一样，模型选不出来）。
 */

function agent(
  name: string,
  description = `${name} does things`,
  scope: SubagentConfiguration["scope"] = "project",
  extra: Partial<SubagentConfiguration> = {},
): SubagentConfiguration {
  return {
    name,
    description,
    systemPrompt: "…",
    filePath: `/agents/${name}.md`,
    scope,
    priority: 0,
    ...extra,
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
    blocks: [createAttachmentBlock(draft.kind, draft.payload, draft.rendered)],
  };
}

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

describe("collectAgentListingState", () => {
  it("没有下发记录（或正文里引用的文字）→ null", () => {
    expect(collectAgentListingState([])).toBeNull();
    expect(
      collectAgentListingState([plainMessage("no listing here")]),
    ).toBeNull();
  });

  it("读回结构化 payload 累积出的已公告集合", () => {
    const draft = buildAgentListingAnnouncement(null, [agent("a")])!;
    const state = collectAgentListingState([metaMessage(draft)])!;

    expect(state.announced.get("a")).toBe(draft.payload.digests[0]);
    expect(state.announced.size).toBe(1);
    expect(state.isEmpty).toBe(false);
  });

  it("按消息顺序折叠多条公告（累积 + 移除）", () => {
    const messages: Message[] = [];
    push(messages, buildAgentListingAnnouncement(null, [agent("a"), agent("b")]));
    push(
      messages,
      buildAgentListingAnnouncement(collectAgentListingState(messages), [
        agent("a"),
        agent("c"),
      ]),
    );

    const state = collectAgentListingState(messages)!;
    expect([...state.announced.keys()].sort()).toEqual(["a", "c"]);
  });

  it("只认元消息里的 attachment，正文里引用的文字不算", () => {
    const draft = buildAgentListingAnnouncement(null, [agent("a")])!;
    expect(
      collectAgentListingState([plainMessage(draft.rendered)]),
    ).toBeNull();
    expect(collectAgentListingState([brokenMetaMessage({ h: "deadbeef0000" })])).toBeNull();

    const nonMeta: Message = {
      ...metaMessage(draft),
      isMeta: false,
      role: "assistant",
    };
    expect(collectAgentListingState([nonMeta])).toBeNull();
  });

  it("把旧的 { hash, body } 公告记为「内容未知的旧全量」", () => {
    const state = collectAgentListingState([
      brokenMetaMessage({ hash: "abc123abc123", body: "- a: a does things" }),
    ])!;
    expect(state).not.toBeNull();
    expect(state.announced.size).toBe(0);
    expect(state.isEmpty).toBe(false);
  });

  it("压缩把 attachment 带走后退化成「没有历史」", () => {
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
});

describe("buildAgentListingAnnouncement", () => {
  it("首次下发全量并写进 attachment payload", () => {
    const draft = buildAgentListingAnnouncement(null, [agent("a"), agent("b")])!;
    expect(draft).toBeTruthy();
    expect(draft.kind).toBe("agent_listing");
    expect(draft.rendered).not.toContain("<!--");
    expect(bodyOf(draft.rendered)).toContain("- a: a does things");
    expect(draft.payload.body).toContain("- a: a does things");
    expect(draft.payload.isInitial).toBe(true);
    expect(draft.payload.addedTypes).toEqual(["a", "b"]);
    expect(draft.payload.addedLines).toEqual([
      "- a: a does things (Tools: *)",
      "- b: b does things (Tools: *)",
    ]);
    expect(draft.payload.removedTypes).toEqual([]);
    expect(renderAgentListingPayload(draft.payload)).toBe(draft.rendered);
  });

  it("集合没变时沉默", () => {
    const first = buildAgentListingAnnouncement(null, [agent("a")])!;
    const last = collectAgentListingState([metaMessage(first)]);
    expect(buildAgentListingAnnouncement(last, [agent("a")])).toBeNull();
  });

  it("只追加新增的子代理（不是全量）", () => {
    const messages: Message[] = [];
    push(messages, buildAgentListingAnnouncement(null, [agent("a")]));

    const next = buildAgentListingAnnouncement(
      collectAgentListingState(messages),
      [agent("a"), agent("b")],
    )!;
    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.addedTypes).toEqual(["b"]);
    expect(next.payload.removedTypes).toEqual([]);
    expect(bodyOf(next.rendered)).toContain("- b: b does things");
    expect(bodyOf(next.rendered)).not.toContain("- a:");
    expect(next.rendered).toContain("not the full list");
  });

  it("描述、工具池变化都会单独重发该类型", () => {
    const messages: Message[] = [];
    push(messages, buildAgentListingAnnouncement(null, [agent("a"), agent("b")]));

    const described = buildAgentListingAnnouncement(
      collectAgentListingState(messages),
      [agent("a", "a now reviews"), agent("b")],
    )!;
    expect(described.payload.addedTypes).toEqual(["a"]);
    expect(bodyOf(described.rendered)).toContain("- a: a now reviews (Tools: *)");
    expect(described.rendered).not.toContain("- b:");
    push(messages, described);

    const retooled = buildAgentListingAnnouncement(
      collectAgentListingState(messages),
      [agent("a", "a now reviews", "project", { tools: ["Read"] }), agent("b")],
    )!;
    expect(retooled.payload.addedTypes).toEqual(["a"]);
    expect(bodyOf(retooled.rendered)).toContain(
      "- a: a now reviews (Tools: Read)",
    );
    expect(retooled.payload.digests[0]).not.toBe(described.payload.digests[0]);
  });

  it("子代理被删除时只发移除项，不重发幸存者", () => {
    const messages: Message[] = [];
    push(messages, buildAgentListingAnnouncement(null, [agent("a"), agent("b"), agent("c")]));

    const next = buildAgentListingAnnouncement(
      collectAgentListingState(messages),
      [agent("a"), agent("c")],
    )!;
    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.addedTypes).toEqual([]);
    expect(next.payload.removedTypes).toEqual(["b"]);
    expect(bodyOf(next.rendered)).toBe(
      ["Subagents no longer available:", "- b"].join("\n"),
    );
  });

  it("多轮累积 A -> B -> C 后沉默", () => {
    const messages: Message[] = [];
    const a = agent("a");
    const b = agent("b");
    const c = agent("c");

    push(messages, buildAgentListingAnnouncement(null, [a]));
    push(
      messages,
      buildAgentListingAnnouncement(collectAgentListingState(messages), [a, b]),
    );
    const addC = buildAgentListingAnnouncement(
      collectAgentListingState(messages),
      [a, b, c],
    )!;
    expect(addC.payload.addedTypes).toEqual(["c"]);
    push(messages, addC);

    const state = collectAgentListingState(messages)!;
    expect([...state.announced.keys()].sort()).toEqual(["a", "b", "c"]);
    expect(buildAgentListingAnnouncement(state, [a, b, c])).toBeNull();
  });

  it("没有子代理且从没下发过 → 沉默；下发过 → 说明旧清单失效，且只说一次", () => {
    expect(buildAgentListingAnnouncement(null, [])).toBeNull();

    const first = buildAgentListingAnnouncement(null, [agent("a")])!;
    const last = collectAgentListingState([metaMessage(first)]);
    const empty = buildAgentListingAnnouncement(last, [])!;
    expect(empty.rendered).toContain("No subagents are currently available");
    expect(empty.payload.listEmpty).toBe(true);
    expect(empty.payload.removedTypes).toEqual(["a"]);
    // 再问一次就不再重复。
    const emptyMarker = collectAgentListingState([metaMessage(empty)]);
    expect(emptyMarker!.isEmpty).toBe(true);
    expect(buildAgentListingAnnouncement(emptyMarker, [])).toBeNull();

    // 清单恢复后重新发全量。
    const revived = buildAgentListingAnnouncement(emptyMarker, [agent("a")])!;
    expect(revived.payload.isInitial).toBe(true);
    expect(revived.rendered).toContain("- a:");
  });

  it("压缩把 attachment 带走后退化成重新下发全量", () => {
    // 历史里只剩普通消息：等价于「没发过」。
    const last = collectAgentListingState([plainMessage("hello")]);
    expect(last).toBeNull();
    const draft = buildAgentListingAnnouncement(last, [agent("a")])!;
    expect(draft.payload.isInitial).toBe(true);
    expect(draft.rendered).toContain("- a:");
  });

  it("预算压缩变化不算内容变化，新增/移除也只报真实差异", () => {
    const long = "x".repeat(200);
    const agents = [
      agent("alpha", long),
      agent("bravo", long),
      agent("zulu", long, "builtin"),
    ];
    const budget = formatAgentsWithinBudget(agents, 10_000).body.length - 1;
    const messages: Message[] = [];

    const first = buildAgentListingAnnouncement(null, agents, budget)!;
    expect(first.rendered).toContain("…");
    push(messages, first);

    const state = collectAgentListingState(messages)!;
    for (let turn = 0; turn < 3; turn++) {
      expect(buildAgentListingAnnouncement(state, agents, budget)).toBeNull();
    }

    const added = agent("charlie", "writes tests");
    const next = buildAgentListingAnnouncement(
      state,
      [...agents, added],
      budget,
    )!;
    expect(next.payload.isInitial).toBe(false);
    expect(next.payload.addedTypes).toEqual(["charlie"]);
    expect(bodyOf(next.rendered)).toContain("- charlie: writes tests");
    expect(next.payload.body).not.toContain("- alpha");
    expect(next.payload.body).not.toContain("- bravo");
  });

  it("预算省略掉的条目也记为已公告，不每轮重发", () => {
    const agents = Array.from({ length: 40 }, (_, index) =>
      agent("agent-" + String(index).padStart(2, "0"), "d"),
    );
    const budget = 400;
    const messages: Message[] = [];

    const first = buildAgentListingAnnouncement(null, agents, budget)!;
    expect(first.rendered).toContain("more subagents not listed");
    expect(first.payload.addedTypes).toHaveLength(40);
    push(messages, first);

    const state = collectAgentListingState(messages)!;
    expect(state.announced.size).toBe(40);
    expect(buildAgentListingAnnouncement(state, agents, budget)).toBeNull();

    const changed = agents.map((entry) =>
      entry.name === "agent-39" ? agent(entry.name, "changed") : entry,
    );
    const next = buildAgentListingAnnouncement(state, changed, budget)!;
    expect(next.payload.addedTypes).toEqual(["agent-39"]);
    expect(next.payload.body).toContain("- agent-39: changed");
  });

  it("renderer fallback returns null for malformed payloads", () => {
    expect(renderAgentListingPayload({ hash: "abc", body: "" })).toBeNull();
    expect(renderAgentListingPayload(null)).toBeNull();
  });
});
