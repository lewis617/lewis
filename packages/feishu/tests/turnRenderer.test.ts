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

  it("renders a tool block's compactParams instead of a missing description", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      {
        type: "tool",
        id: "t1",
        name: "Read",
        parameters: JSON.stringify({ file_path: "/tmp/a.ts" }),
        compactParams: "  a.ts:1-20 ",
        stage: "end",
      },
    ]);
    expect(renderer.apply([message])).toEqual(["**Read** a.ts:1-20"]);
  });

  it("prefers compactParams over the description argument on the same block", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      {
        type: "tool",
        id: "t1",
        name: "Bash",
        parameters: JSON.stringify({ description: "from description" }),
        compactParams: "pnpm test",
        stage: "end",
      },
    ]);
    expect(renderer.apply([message])).toEqual(["**Bash** pnpm test"]);
  });

  it("falls back to description when compactParams is empty and to the bare name when both are absent", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      {
        type: "tool",
        id: "t1",
        name: "Bash",
        parameters: JSON.stringify({ description: "list  files" }),
        compactParams: "",
        stage: "end",
      },
      {
        type: "tool",
        id: "t2",
        name: "Grep",
        parameters: JSON.stringify({ query: "foo" }),
        compactParams: "  ",
        stage: "end",
      },
    ]);
    expect(renderer.apply([message])).toEqual([
      "**Bash** list files",
      "**Grep**",
    ]);
  });

  it("uses compactParams that arrives incrementally on a running update", () => {
    const renderer = new TurnRenderer();
    renderer.onAssistantMessageAdded({ id: "a1", role: "assistant", blocks: [] });
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Grep",
        stage: "start",
        parameters: "",
      }),
    ).toEqual([]);
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Grep",
        stage: "running",
        parameters: JSON.stringify({ pattern: "foo", path: "src" }),
        compactParams: "  foo\n in src ",
      }),
    ).toEqual(["**Grep** foo in src"]);
    // end / late updates still do not re-emit or reopen the line.
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Grep",
        stage: "end",
        shortResult: "3 matches",
        success: true,
      }),
    ).toEqual([]);
  });

  it("waits for the authoritative running frame before emitting a streamed tool", () => {
    const renderer = new TurnRenderer();
    renderer.onAssistantMessageAdded({ id: "a1", role: "assistant", blocks: [] });

    // Real Skill notification sequence: streamed deltas accumulate into a
    // complete JSON object (no description, no compactParams yet).
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Skill",
        stage: "streaming",
        parametersChunk: '{"skill_name":',
      }),
    ).toEqual([]);
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Skill",
        stage: "streaming",
        parametersChunk: '"settings"}',
      }),
    ).toEqual([]);

    // The authoritative running frame carries compactParams; only now does the
    // tool emit, and it uses compactParams rather than the bare tool name.
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Skill",
        stage: "running",
        parameters: JSON.stringify({ skill_name: "settings" }),
        compactParams: "settings",
      }),
    ).toEqual(["**Skill** settings"]);

    // end must not re-emit, and late updates must not reopen the block.
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Skill",
        stage: "end",
        parameters: JSON.stringify({ skill_name: "settings" }),
        compactParams: "settings",
        success: true,
      }),
    ).toEqual([]);
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Skill",
        stage: "running",
        shortResult: "late",
      }),
    ).toEqual([]);
  });

  it("emits a streamed Bash tool once on the running frame with compactParams", () => {
    const renderer = new TurnRenderer();
    renderer.onAssistantMessageAdded({ id: "a1", role: "assistant", blocks: [] });

    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Bash",
        stage: "streaming",
        parametersChunk: '{"command":"ls",',
      }),
    ).toEqual([]);
    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Bash",
        stage: "streaming",
        parametersChunk: '"description":"list files"}',
      }),
    ).toEqual([]);

    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Bash",
        stage: "running",
        parameters: JSON.stringify({ command: "ls", description: "list files" }),
        compactParams: "ls",
      }),
    ).toEqual(["**Bash** ls"]);

    expect(
      renderer.onToolBlockUpdated({
        id: "t1",
        messageId: "a1",
        name: "Bash",
        stage: "end",
        parameters: JSON.stringify({ command: "ls", description: "list files" }),
        compactParams: "ls",
        success: true,
      }),
    ).toEqual([]);
  });

  it("still renders a parseable streaming tool block in an apply() snapshot", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      {
        type: "tool",
        id: "t1",
        name: "Skill",
        parameters: JSON.stringify({ skill_name: "settings" }),
        compactParams: "settings",
        stage: "streaming",
      },
    ]);
    expect(renderer.apply([message])).toEqual(["**Skill** settings"]);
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

  it("emits every notice level immediately, keeps abort artifacts, and does not dedupe", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      { type: "notice", level: "info", content: "info text" },
      { type: "notice", level: "warning", content: "warning text" },
      { type: "notice", level: "error", content: "Request was aborted" },
      { type: "notice", level: "error", content: "Operation cancelled by user" },
      { type: "notice", level: "error", content: "  Something   broke\n" },
    ]);
    const expected = [
      "info text",
      "warning text",
      "Error: Request was aborted",
      "Error: Operation cancelled by user",
      "Error: Something broke",
    ];
    expect(renderer.apply([message])).toEqual(expected);
    // No dedupe: re-applying the same snapshot emits every notice again.
    expect(renderer.apply([message])).toEqual(expected);
    expect(renderer.finish()).toEqual([]);
  });

  it("flushes buffered text ahead of a notice in the same message", () => {
    const renderer = new TurnRenderer();
    const message = assistant("a1", [
      { type: "text", content: "partial answer", stage: "streaming" },
      { type: "notice", level: "error", content: "Web content processing request was aborted" },
      { type: "notice", level: "error", content: "rate limited" },
    ]);
    expect(renderer.apply([message])).toEqual([
      "partial answer\n\nError: Web content processing request was aborted",
      "Error: rate limited",
    ]);
    expect(renderer.finish()).toEqual([]);
  });

  it("drops buffered text but keeps already-emitted notices when finished aborted", () => {
    const renderer = new TurnRenderer();
    expect(renderer.onNoticeAdded({ level: "error", content: "boom" })).toEqual([
      "Error: boom",
    ]);
    renderer.onAssistantContentUpdated({
      messageId: "a1",
      chunk: "half",
      stage: "streaming",
    });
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

  it("emits incremental notices of every level in real time without dedupe", () => {
    const renderer = new TurnRenderer();
    renderer.onAssistantMessageAdded({ id: "a1", role: "assistant", blocks: [] });
    renderer.onAssistantContentUpdated({
      messageId: "a1",
      chunk: "partial answer",
      stage: "streaming",
    });
    // Emitted right away (no finish needed), flushing buffered text first.
    expect(renderer.onNoticeAdded({ level: "warning", content: "warning" })).toEqual([
      "partial answer\n\nwarning",
    ]);
    expect(
      renderer.onNoticeAdded({
        level: "error",
        content: "Web content processing request was aborted",
      }),
    ).toEqual(["Error: Web content processing request was aborted"]);
    expect(
      renderer.onNoticeAdded({ level: "error", content: "  rate   limited " }),
    ).toEqual(["Error: rate limited"]);
    // Repeated content is emitted every time, at any level.
    expect(
      renderer.onNoticeAdded({ level: "error", content: "rate limited" }),
    ).toEqual(["Error: rate limited"]);
    expect(
      renderer.onNoticeAdded({ level: "info", content: "rate limited" }),
    ).toEqual(["rate limited"]);
    expect(renderer.finish()).toEqual([]);
  });

  it("does not dedupe between real-time notices and the snapshot path", () => {
    const renderer = new TurnRenderer();
    expect(
      renderer.onNoticeAdded({ level: "warning", content: "already shown" }),
    ).toEqual(["already shown"]);

    const snapshot = assistant("a1", [
      { type: "notice", level: "warning", content: "already shown" },
      { type: "notice", level: "error", content: "seen only in snapshot" },
    ]);
    // Snapshot notices are emitted regardless of what the real-time path sent.
    expect(renderer.apply([snapshot])).toEqual([
      "already shown",
      "Error: seen only in snapshot",
    ]);

    // A real-time notice matching a snapshot notice is not suppressed either.
    expect(
      renderer.onNoticeAdded({ level: "error", content: "seen only in snapshot" }),
    ).toEqual(["Error: seen only in snapshot"]);
  });

  it("discards buffered text of a discarded message while emitted notices stay sent", () => {
    const renderer = new TurnRenderer();
    renderer.onAssistantMessageAdded({ id: "a1", role: "assistant", blocks: [] });
    renderer.onAssistantContentUpdated({
      messageId: "a1",
      chunk: "half streamed ",
      stage: "streaming",
    });
    // Notices already leave in real time, so discarding cannot retract them.
    expect(renderer.onNoticeAdded({ level: "error", content: "old boom" })).toEqual([
      "half streamed\n\nError: old boom",
    ]);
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
