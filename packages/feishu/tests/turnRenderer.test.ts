import { describe, expect, it } from "vitest";

import { TurnRenderer } from "../src/bridge/turnRenderer.js";
import type { Message, ToolBlock } from "../src/bridge/types.js";

function assistant(id: string, blocks: Message["blocks"]): Message {
  return { id, role: "assistant", blocks };
}

describe("TurnRenderer", () => {
  it("emits assistant text incrementally without duplicating on repeated snapshots", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [{ type: "text", content: "", stage: "streaming" }]);
    expect(renderer.apply([message])).toEqual([]);

    message.blocks = [{ type: "text", content: "Hello", stage: "streaming" }];
    expect(renderer.apply([message])).toEqual([]); // buffered until flush

    message.blocks = [{ type: "text", content: "Hello world", stage: "streaming" }];
    expect(renderer.apply([message])).toEqual([]);

    expect(renderer.finish()).toEqual(["Hello world"]);
    expect(renderer.finish()).toEqual([]);
  });

  it("emits one tool line when arguments are authoritative, flushing prior text", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      { type: "text", content: "Checking the repo.\n", stage: "streaming" },
    ]);
    expect(renderer.apply([message])).toEqual([]);

    const streamingTool: ToolBlock = {
      type: "tool",
      id: "tool-1",
      name: "Bash",
      parameters: "",
      parametersChunk: '{"descri',
      stage: "streaming",
    };
    message.blocks = [...(message.blocks ?? []), streamingTool];
    expect(renderer.apply([message])).toEqual([]);

    streamingTool.parameters = JSON.stringify({ command: "ls", description: " list   files " });
    streamingTool.stage = "running";
    expect(renderer.apply([message])).toEqual(["Checking the repo.\n\n**Bash** list files"]);

    // Re-applying later snapshots must not emit the tool again.
    message.blocks = [
      { type: "text", content: "Checking the repo.\nDone.", stage: "streaming" },
      streamingTool,
    ];
    expect(renderer.apply([message])).toEqual([]);
    expect(renderer.finish()).toEqual(["Done."]);
  });

  it("formats tool without description as bold tool name only", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      { type: "tool", id: "t1", name: "Read", parameters: JSON.stringify({ file_path: "/x" }), stage: "end" },
      { type: "tool", id: "t2", name: "Search", parameters: "", stage: "running" },
    ]);
    expect(renderer.apply([message])).toEqual(["**Read**", "**Search**"]);
  });

  it("waits for an unready tool before processing later blocks", () => {
    const renderer = new TurnRenderer();
    const tool: ToolBlock = {
      type: "tool",
      id: "t1",
      name: "Grep",
      parameters: "",
      stage: "streaming",
    };
    const message = assistant("a1", [
      tool,
      { type: "text", content: "after tool", stage: "streaming" },
    ]);
    expect(renderer.apply([message])).toEqual([]);

    tool.parameters = JSON.stringify({ description: "find usages" });
    tool.stage = "running";
    expect(renderer.apply([message])).toEqual(["**Grep** find usages"]);
    expect(renderer.finish()).toEqual(["after tool"]);
  });

  it("renders multiple assistant messages in order across rounds", () => {
    const renderer = new TurnRenderer();
    const first = assistant("a1", [
      { type: "text", content: "round one", stage: "end" },
      { type: "tool", id: "t1", name: "Bash", parameters: JSON.stringify({ description: "ls" }), stage: "end" },
    ]);
    expect(renderer.apply([first])).toEqual(["round one\n\n**Bash** ls"]);

    const second = assistant("a2", [
      { type: "text", content: "round two", stage: "streaming" },
    ]);
    expect(renderer.apply([first, second])).toEqual([]);
    expect(renderer.finish()).toEqual(["round two"]);
  });

  it("collects error notices as a single ❌ message and ignores abort artifacts", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      { type: "notice", level: "info", content: "info text" },
      { type: "notice", level: "warning", content: "warning text" },
      { type: "notice", level: "error", content: "Request was aborted" },
      { type: "notice", level: "error", content: "Operation cancelled by user" },
      { type: "notice", level: "error", content: "  Something   broke\n" },
    ]);
    expect(renderer.apply([message])).toEqual([]);
    expect(renderer.apply([message])).toEqual([]);
    expect(renderer.finish()).toEqual(["❌ Something broke"]);
  });

  it("returns buffered text before ❌ when both exist", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      { type: "text", content: "partial answer", stage: "streaming" },
      { type: "notice", level: "error", content: "Web content processing request was aborted" },
      { type: "notice", level: "error", content: "rate limited" },
    ]);
    expect(renderer.apply([message])).toEqual([]);
    expect(renderer.finish()).toEqual(["partial answer", "❌ rate limited"]);
  });

  it("drops buffered text and notices when finished aborted", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      { type: "text", content: "half", stage: "streaming" },
      { type: "notice", level: "error", content: "boom" },
    ]);
    renderer.apply([message]);
    expect(renderer.finish({ aborted: true })).toEqual([]);
    expect(renderer.finish()).toEqual([]);
  });

  it("renders incremental content and tool notifications without duplicates", () => {
    const renderer = new TurnRenderer();
    expect(
      renderer.onAssistantMessageAdded({ id: "a1", role: "assistant", blocks: [] }),
    ).toEqual([]);
    expect(
      renderer.onAssistantContentUpdated({
        messageId: "a1",
        chunk: "Let ",
        stage: "streaming",
      }),
    ).toEqual([]);
    expect(
      renderer.onAssistantContentUpdated({
        messageId: "a1",
        chunk: "me check.",
        stage: "streaming",
      }),
    ).toEqual([]);
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Bash",
        stage: "start",
        parameters: "",
      }),
    ).toEqual([]);
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Bash",
        stage: "streaming",
        parametersChunk: '{"desc',
      }),
    ).toEqual([]);
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Bash",
        stage: "running",
        parameters: JSON.stringify({ description: "list files" }),
      }),
    ).toEqual(["Let me check.\n\n**Bash** list files"]);

    // end / repeated updates must not re-emit the tool line; a late running
    // update after end must not reopen the finished block.
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Bash",
        stage: "end",
        parameters: JSON.stringify({ description: "list files" }),
        success: true,
      }),
    ).toEqual([]);
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        stage: "running",
        shortResult: "late",
      }),
    ).toEqual([]);
    expect(
      renderer.onAssistantContentUpdated({
        messageId: "a1",
        chunk: "Done.",
        stage: "streaming",
      }),
    ).toEqual([]);
    expect(
      renderer.onAssistantContentUpdated({
        messageId: "a1",
        chunk: "",
        stage: "end",
      }),
    ).toEqual([]);
    expect(renderer.finish()).toEqual(["Done."]);
  });

  it("ingests a full non-streaming assistantMessageAdded snapshot", () => {
    const renderer = new TurnRenderer();
    const outgoing = renderer.onAssistantMessageAdded({
      id: "a1",
      role: "assistant",
      blocks: [
        { type: "text", content: "Checking." },
        {
          type: "tool",
          id: "t1",
          name: "Read",
          parameters: JSON.stringify({ description: "read the file" }),
          stage: "start",
        },
      ],
    });
    expect(outgoing).toEqual(["Checking.\n\n**Read** read the file"]);
    expect(renderer.finish()).toEqual([]);
  });

  it("collects incremental error notices and dedupes them", () => {
    const renderer = new TurnRenderer();
    renderer.onAssistantMessageAdded({ id: "a1", role: "assistant", blocks: [] });
    renderer.onAssistantContentUpdated({
      messageId: "a1",
      chunk: "partial answer",
      stage: "streaming",
    });
    renderer.onNoticeAdded({ level: "warning", content: "warning" });
    renderer.onNoticeAdded({
      level: "error",
      content: "Web content processing request was aborted",
    });
    renderer.onNoticeAdded({ level: "error", content: "  rate   limited " });
    renderer.onNoticeAdded({ level: "error", content: "rate limited" });
    expect(renderer.finish()).toEqual(["partial answer", "❌ rate limited"]);
    expect(renderer.finish()).toEqual([]);
  });

  it("discards buffered text and notices belonging to a discarded message", () => {
    const renderer = new TurnRenderer();
    renderer.onAssistantMessageAdded({ id: "a1", role: "assistant", blocks: [] });
    renderer.onAssistantContentUpdated({
      messageId: "a1",
      chunk: "half streamed ",
      stage: "streaming",
    });
    renderer.onNoticeAdded({ level: "error", content: "old boom" });
    expect(renderer.onAssistantMessageDiscarded("a1")).toEqual([]);
    expect(
      renderer.onAssistantContentUpdated({
        messageId: "a1",
        chunk: "stale",
        stage: "streaming",
      }),
    ).toEqual([]);

    renderer.onAssistantMessageAdded({ id: "a2", role: "assistant", blocks: [] });
    renderer.onAssistantContentUpdated({
      messageId: "a2",
      chunk: "final answer",
      stage: "streaming",
    });
    expect(renderer.finish()).toEqual(["final answer"]);
  });
});
