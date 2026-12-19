import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import stringWidth from "string-width";
import { render } from "../helpers/inkHarness.js";
import { ConfirmationDetails } from "../../src/components/ConfirmationDetails.js";
import { stripAnsiColors } from "@core/index.js";

/** Strip colors and assert no rendered row exceeds the terminal width. */
const frameLines = (frame: string): string[] =>
  stripAnsiColors(frame)
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""));

const expectWithinWidth = (frame: string, columns: number) => {
  for (const line of frameLines(frame)) {
    expect(stringWidth(line)).toBeLessThanOrEqual(columns);
  }
};

/** Content of the command block with line breaks and indentation removed, so a
 *  wrapped (possibly mid-token) command can still be compared against the raw
 *  command string. */
const unwrappedCommandText = (frame: string): string => {
  // Do not trim line ends here: a space that happened to fall on a wrap
  // boundary is still part of the command.
  const lines = stripAnsiColors(frame).split("\n");
  const start = lines.findIndex((line) => line.includes("Execute command:"));
  if (start === -1) return "";
  const block: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    // Stop at the card's bottom border or the scroll outlet below the content.
    if (i > start && (/^─+$/.test(line) || /^[↓↑] |^PgUp\/PgDn/.test(line))) {
      break;
    }
    block.push(line);
  }
  return block
    .map((line) =>
      line
        .replace(/^Execute command:\s*/, "")
        .replace(/^\s+/, ""),
    )
    .join("");
};

/** The characters of the command, ignoring whitespace: a line break inserted by
 *  wrapping stands in for the space that fell on the wrap boundary. */
const commandChars = (value: string): string => value.replace(/\s+/g, "");

describe("ConfirmationDetails shell command display", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("wraps a long single-line command at the terminal width and keeps the tail visible", async () => {
    const command = `echo ${Array.from({ length: 8 }, (_, i) => `segment-${i}`).join(" ")} tail-marker`;
    const { lastFrame, settleUntil } = render(
      <ConfirmationDetails
        toolName="Bash"
        toolInput={{ command }}
        maxHeight={20}
      />,
      { columns: 40, rows: 24 },
    );

    await settleUntil(
      (frame) => stripAnsiColors(frame).includes("tail-marker"),
      "tail of the wrapped command",
    );

    const frame = lastFrame() || "";
    expect(stripAnsiColors(frame)).toContain("Execute command: echo");
    expect(stripAnsiColors(frame)).toContain("tail-marker");
    expect(stripAnsiColors(frame)).not.toContain("…");
    expect(commandChars(unwrappedCommandText(frame))).toBe(commandChars(command));
    expectWithinWidth(frame, 40);
  });

  it("keeps every line of a multi-line command (heredoc) with continuation indentation", async () => {
    const command = [
      "cat <<'EOF' > /tmp/out.txt",
      "first line",
      "second line",
      "EOF",
      "echo done",
    ].join("\n");
    const { lastFrame, settleUntil } = render(
      <ConfirmationDetails
        toolName="Bash"
        toolInput={{ command }}
        maxHeight={20}
      />,
      { columns: 60, rows: 24 },
    );

    await settleUntil(
      (frame) => stripAnsiColors(frame).includes("echo done"),
      "last line of the heredoc",
    );

    const frame = lastFrame() || "";
    const text = stripAnsiColors(frame);
    expect(text).toContain("Execute command: cat <<'EOF' > /tmp/out.txt");
    expect(text).toContain("first line");
    expect(text).toContain("second line");
    expect(text).toContain("EOF");
    expect(text).toContain("echo done");
    expect(text).not.toContain("…");
    // Continuation lines are indented; the label line is not.
    expect(frameLines(frame).some((line) => line.startsWith("  first line"))).toBe(
      true,
    );
    expectWithinWidth(frame, 60);
  });

  it("hard-wraps a long unbreakable URL in a narrow terminal without losing its end", async () => {
    const url = `https://example.com/${"a".repeat(80)}/end`;
    const command = `curl ${url}`;
    const { lastFrame, settleUntil } = render(
      <ConfirmationDetails
        toolName="Bash"
        toolInput={{ command }}
        maxHeight={30}
      />,
      { columns: 30, rows: 40 },
    );

    await settleUntil(
      (frame) => stripAnsiColors(frame).includes("end"),
      "end of the long URL",
    );

    const frame = lastFrame() || "";
    expect(commandChars(unwrappedCommandText(frame))).toBe(commandChars(command));
    expect(stripAnsiColors(frame)).not.toContain("…");
    expectWithinWidth(frame, 30);
  });

  it("wraps CJK wide characters by display width, not code point count", async () => {
    const command =
      "echo 首先我们需要检查这个目录下面所有的配置文件然后逐个确认内容是否正确结束";
    const { lastFrame, settleUntil } = render(
      <ConfirmationDetails
        toolName="Bash"
        toolInput={{ command }}
        maxHeight={30}
      />,
      { columns: 30, rows: 40 },
    );

    await settleUntil(
      (frame) => stripAnsiColors(frame).includes("结束"),
      "end of the CJK command",
    );

    const frame = lastFrame() || "";
    expect(commandChars(unwrappedCommandText(frame))).toBe(commandChars(command));
    expect(stripAnsiColors(frame)).not.toContain("…");
    expectWithinWidth(frame, 30);
  });

  it("pages a command taller than the viewport with explicit indicators and keys", async () => {
    const command = Array.from(
      { length: 20 },
      (_, i) => `echo line-${i}`,
    ).join("\n");
    const { stdin, lastFrame, settleUntil } = render(
      <ConfirmationDetails
        toolName="Bash"
        toolInput={{ command }}
        maxHeight={10}
      />,
      { columns: 60, rows: 24 },
    );

    // 10 rows budget - 1 header row - 2 indicator rows - 1 hint row = 6 rows.
    await settleUntil(
      (frame) => stripAnsiColors(frame).includes("↓ 14 more"),
      "down indicator for the folded command",
    );
    let frame = stripAnsiColors(lastFrame() || "");
    expect(frame).toContain("echo line-0");
    expect(frame).not.toContain("echo line-6");
    expect(frame).not.toContain("echo line-19");
    expect(frame).toContain("PgUp/PgDn page • Ctrl+u/d half page");

    // Page down far enough to reach the final line.
    for (let i = 0; i < 4; i++) {
      stdin.write("\u001B[6~");
      await settleUntil(
        (current) => {
          const text = stripAnsiColors(current);
          return text.includes(`line-${Math.min(19, (i + 1) * 6)}`) ||
            text.includes("↑ ");
        },
        "next page of the command",
      );
    }
    await vi.waitFor(() => {
      const text = stripAnsiColors(lastFrame() || "");
      expect(text).toContain("echo line-19");
      expect(text).toContain("↑ 14 more");
      expect(text).not.toContain("↓ ");
    });

    // Ctrl+u scrolls half a page back up and brings the up/down outlet back.
    stdin.write("\u0015");
    await settleUntil(
      (current) => stripAnsiColors(current).includes("↑ 11 more"),
      "half-page scroll up",
    );
    frame = stripAnsiColors(lastFrame() || "");
    expect(frame).toContain("↓ 3 more");
    expect(frame).toContain("PgUp/PgDn page • Ctrl+u/d half page");
  });

  it("still displays non-shell tool confirmations as before", async () => {
    const { lastFrame, settleUntil } = render(
      <ConfirmationDetails
        toolName="Write"
        toolInput={{
          file_path:
            "/home/user/project/very/long/path/that/would/overflow/a/narrow/terminal/file.txt",
          content: "hello\nworld\n",
        }}
        maxHeight={20}
      />,
      { columns: 50, rows: 24 },
    );

    await settleUntil(
      (frame) => stripAnsiColors(frame).includes("Write to file:"),
      "non-shell header",
    );

    const frame = lastFrame() || "";
    expect(stripAnsiColors(frame)).toContain("Write to file:");
    // The non-shell header stays a single truncating line.
    expect(frameLines(frame).some((line) => line.includes("Write to file:"))).toBe(
      true,
    );
    expectWithinWidth(frame, 50);
  });
});
