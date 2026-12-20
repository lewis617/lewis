import { describe, expect, it } from "vitest";

import {
  ProcessCard,
  buildProcessCard,
  formatCardToolLine,
  formatElapsed,
  runningCardText,
  settledCardText,
} from "../src/bridge/turnCard.js";

describe("formatElapsed", () => {
  it("reads seconds under a minute and minutes above", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(12_400)).toBe("12s");
    expect(formatElapsed(60_000)).toBe("1m");
    expect(formatElapsed(63_000)).toBe("1m 3s");
  });
});

describe("formatCardToolLine", () => {
  it("drops the tool name when the call carries a description", () => {
    expect(
      formatCardToolLine({
        name: "Bash",
        parameters: JSON.stringify({ command: "ls", description: "  list   files " }),
        stage: "running",
      }),
    ).toBe("list files");
  });

  it("prefers the daemon's compactParams summary", () => {
    expect(
      formatCardToolLine({
        name: "Bash",
        parameters: JSON.stringify({ command: "ls", description: "list files" }),
        compactParams: "list files",
        stage: "running",
      }),
    ).toBe("list files");
  });

  it("keeps the tool name when the call has no description", () => {
    expect(
      formatCardToolLine({ name: "Read", compactParams: "a.ts:1-20", stage: "end" }),
    ).toBe("Read a.ts:1-20");
    expect(formatCardToolLine({ name: "Read", stage: "end" })).toBe("Read");
  });

  it("keeps the previous line when a wait-only call reports in", () => {
    expect(formatCardToolLine({ name: "Poll", stage: "running" })).toBeUndefined();
    expect(formatCardToolLine({ name: "Poll", stage: "end" })).toBeUndefined();

    const card = new ProcessCard(0);
    card.noteTool("tool-1", {
      name: "Bash",
      parameters: JSON.stringify({ command: "ls", description: "list files" }),
      stage: "running",
    });
    card.noteTool("tool-2", { name: "Poll", stage: "running" });
    card.noteTool("tool-3", { name: "Poll", stage: "end" });
    expect(card.toolLine).toBe("list files");
  });

  it("waits until the call executes before naming it", () => {
    expect(
      formatCardToolLine({
        name: "Bash",
        parameters: JSON.stringify({ command: "ls", description: "list files" }),
        stage: "streaming",
      }),
    ).toBeUndefined();
  });
});

describe("ProcessCard", () => {
  const bashRunning = {
    name: "Bash",
    parameters: JSON.stringify({ command: "ls", description: "list files" }),
    stage: "running",
  };

  it("counts each tool once and keeps the line of the latest started call", () => {
    const card = new ProcessCard(1_000);

    expect(
      card.noteTool("tool-1", {
        name: "Bash",
        parameters: JSON.stringify({ command: "ls" }),
        stage: "streaming",
      }),
    ).toBe(true);
    expect(card.toolCount).toBe(1);
    expect(card.toolLine).toBeUndefined();

    expect(card.noteTool("tool-1", bashRunning)).toBe(true);
    expect(card.toolCount).toBe(1);
    expect(card.toolLine).toBe("list files");

    // The same frame twice changes nothing.
    expect(card.noteTool("tool-1", bashRunning)).toBe(false);

    expect(
      card.noteTool("tool-2", { name: "Read", compactParams: "a.ts", stage: "end" }),
    ).toBe(true);
    expect(card.toolCount).toBe(2);
    expect(card.toolLine).toBe("Read a.ts");
  });

  it("renders the running line with elapsed time and the settled line with the count", () => {
    const card = new ProcessCard(1_000);
    card.noteTool("tool-1", bashRunning);

    expect(card.runningText(13_000)).toBe("**list files** · 用时 12s");
    expect(card.settledText(19_000)).toBe("1 次工具调用 · 用时 18s");
    expect(card.settledText(19_000, true)).toBe("已中断 · 1 次工具调用 · 用时 18s");
  });

  it("says it is still thinking, with the clock running, before a call has started", () => {
    const card = new ProcessCard(0);
    expect(card.runningText(3_000)).toBe("正在思考 · 用时 3s");
    expect(runningCardText(undefined, 3_000)).toBe("正在思考 · 用时 3s");
    expect(settledCardText(0, 4_000)).toBe("思考完成 · 用时 4s");
    expect(settledCardText(0, 4_000, true)).toBe("已中断 · 用时 4s");
  });

  it("carries a status of its own in front of the clock instead of a tool line", () => {
    const card = new ProcessCard(0);

    card.setLine("压缩中");
    expect(card.runningText(3_000)).toBe("**压缩中** · 用时 3s");

    card.setLine(undefined);
    expect(card.runningText(4_000)).toBe("正在思考 · 用时 4s");
  });
});

describe("buildProcessCard", () => {
  it("puts the line in a schema 2.0 card that updates for every member of a chat", () => {
    expect(buildProcessCard("4 次工具调用 · 用时 18s")).toEqual({
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      body: {
        elements: [{ tag: "markdown", content: "4 次工具调用 · 用时 18s" }],
      },
    });
  });
});
