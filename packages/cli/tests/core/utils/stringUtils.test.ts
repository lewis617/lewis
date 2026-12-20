import { describe, it, expect } from "vitest";
import {
  clipLineFromLeft,
  formatByteSize,
  getLastLines,
  parseCustomHeaders,
  recoverTruncatedJson,
  removeCodeBlockWrappers,
  tailForDisplay,
  TASK_OUTPUT_TAIL_BYTES,
  TASK_OUTPUT_TAIL_LINES,
} from "@core/utils/stringUtils.js";

describe("getLastLines", () => {
  it("should return empty string for empty input", () => {
    expect(getLastLines("", 5)).toBe("");
  });

  it("should return empty string for count <= 0", () => {
    expect(getLastLines("some text", 0)).toBe("");
    expect(getLastLines("some text", -1)).toBe("");
  });

  it("should return all lines if input has fewer lines than count", () => {
    const input = "line 1\nline 2";
    expect(getLastLines(input, 5)).toBe("line 1\nline 2");
  });

  it("should return all lines if input has exactly count lines", () => {
    const input = "line 1\nline 2";
    expect(getLastLines(input, 2)).toBe("line 1\nline 2");
  });

  it("should return the last N lines correctly", () => {
    const input = "line 1\nline 2\nline 3\nline 4\nline 5";
    expect(getLastLines(input, 3)).toBe("line 3\nline 4\nline 5");
  });

  it("should handle trailing newline correctly", () => {
    const input = "line 1\nline 2\n";
    // If it ends with \n, the last "line" is actually empty,
    // but typically getLastLines would include the text after the last \n.
    // "line 1\nline 2\n" -> lines are ["line 1", "line 2", ""]
    // last 2 lines should be "line 2\n"
    expect(getLastLines(input, 2)).toBe("line 2\n");
  });

  it("should handle single line input correctly", () => {
    const input = "line 1";
    expect(getLastLines(input, 1)).toBe("line 1");
    expect(getLastLines(input, 5)).toBe("line 1");
  });

  it("should handle input without newlines", () => {
    const input = "no newlines here";
    expect(getLastLines(input, 1)).toBe("no newlines here");
  });

  it("should handle multiple newlines at the start", () => {
    const input = "\n\nline 1";
    expect(getLastLines(input, 1)).toBe("line 1");
    expect(getLastLines(input, 2)).toBe("\nline 1");
    expect(getLastLines(input, 3)).toBe("\n\nline 1");
    expect(getLastLines(input, 4)).toBe("\n\nline 1");
  });
});

describe("tailForDisplay", () => {
  const ANSI_RED = "\u001b[31m";

  it("returns nothing for empty input", () => {
    const result = tailForDisplay("");
    expect(result).toEqual({
      lines: [],
      text: "",
      sourceBytes: 0,
      truncated: false,
    });
  });

  it("keeps the last maxLines lines and reports what it dropped", () => {
    const input = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const result = tailForDisplay(input);
    expect(TASK_OUTPUT_TAIL_LINES).toBe(10);
    expect(result.lines).toHaveLength(10);
    expect(result.lines[0]).toBe("line 40");
    expect(result.lines[9]).toBe("line 49");
    expect(result.truncated).toBe(true);
    expect(result.sourceBytes).toBe(Buffer.byteLength(input, "utf8"));
  });

  it("is not truncated when everything fits", () => {
    const result = tailForDisplay("a\nb\nc");
    expect(result.lines).toEqual(["a", "b", "c"]);
    expect(result.truncated).toBe(false);
  });

  it("ignores trailing empty lines", () => {
    expect(tailForDisplay("a\nb\n\n").lines).toEqual(["a", "b"]);
  });

  it("caps a single gigantic line by bytes, keeping the tail", () => {
    const input = `HEAD ${"x".repeat(TASK_OUTPUT_TAIL_BYTES * 4)} TAIL`;
    const result = tailForDisplay(input);
    expect(result.truncated).toBe(true);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0].endsWith("TAIL")).toBe(true);
    // The kept text never exceeds the byte window (minus the dropped partial line).
    expect(Buffer.byteLength(result.lines[0], "utf8")).toBeLessThanOrEqual(
      TASK_OUTPUT_TAIL_BYTES,
    );
    expect(result.lines[0]).not.toContain("HEAD");
  });

  it("resolves carriage returns to what the terminal shows last", () => {
    const result = tailForDisplay("0%\r50%\r100%\nnext");
    expect(result.lines).toEqual(["100%", "next"]);
  });

  it("keeps CRLF lines intact", () => {
    const result = tailForDisplay("a\r\nb\r\n");
    expect(result.lines).toEqual(["a", "b"]);
  });

  it("strips ANSI escapes before counting lines and width", () => {
    const result = tailForDisplay(`${ANSI_RED}red${"\u001b[0m"} text`, {
      maxColumns: 9,
    });
    expect(result.lines).toEqual(["red text"]);
    expect(result.truncated).toBe(false);
  });

  it("clips an over-wide line from the left, keeping its tail", () => {
    const result = tailForDisplay("abcdefghijklmnop", { maxColumns: 6 });
    expect(result.truncated).toBe(true);
    expect(result.lines[0]).toBe("…lmnop");
    expect(result.lines[0].startsWith("…")).toBe(true);
    expect(result.lines[0].endsWith("p")).toBe(true);
  });

  it("counts wide (CJK) characters as two columns", () => {
    const result = tailForDisplay("中文中文中文", { maxColumns: 7 });
    // "…" (1) + three CJK chars (6) = 7 columns: the last three of 中文中文中文.
    expect(result.lines[0]).toBe("…文中\u6587");
  });

  it("collapses tabs and drops other control characters", () => {
    const result = tailForDisplay("a\tb\u0007c");
    expect(result.lines).toEqual(["a bc"]);
  });
});

describe("clipLineFromLeft", () => {
  it("leaves a line that fits untouched", () => {
    expect(clipLineFromLeft("short", 10)).toEqual({
      line: "short",
      clipped: false,
    });
  });

  it("keeps the tail behind an ellipsis", () => {
    const { line, clipped } = clipLineFromLeft("0123456789", 5);
    expect(clipped).toBe(true);
    expect(line).toBe("…6789");
  });
});

describe("formatByteSize", () => {
  it("uses B, KB and MB", () => {
    expect(formatByteSize(512)).toBe("512B");
    expect(formatByteSize(2048)).toBe("2.0KB");
    expect(formatByteSize(3 * 1024 * 1024)).toBe("3.0MB");
  });
});

describe("removeCodeBlockWrappers", () => {
  it("should remove code block wrappers with language", () => {
    const input = "```typescript\nconst x = 1;\n```";
    expect(removeCodeBlockWrappers(input)).toBe("const x = 1;");
  });

  it("should remove code block wrappers without language", () => {
    const input = "```\nconst x = 1;\n```";
    expect(removeCodeBlockWrappers(input)).toBe("const x = 1;");
  });

  it("should return original content if no wrappers", () => {
    const input = "const x = 1;";
    expect(removeCodeBlockWrappers(input)).toBe("const x = 1;");
  });

  it("should handle content with multiple lines", () => {
    const input = "```\nline 1\nline 2\n```";
    expect(removeCodeBlockWrappers(input)).toBe("line 1\nline 2");
  });
});

describe("parseCustomHeaders", () => {
  it("should parse a single header", () => {
    const input = "X-Test: 123";
    const result = parseCustomHeaders(input);
    expect(result).toEqual({ "X-Test": "123" });
  });

  it("should parse multiple headers separated by newlines", () => {
    const input = "X-Test: 123\nY-Header: abc";
    const result = parseCustomHeaders(input);
    expect(result).toEqual({
      "X-Test": "123",
      "Y-Header": "abc",
    });
  });

  it("should handle \r\n as separator", () => {
    const input = "X-Test: 123\r\nY-Header: abc";
    const result = parseCustomHeaders(input);
    expect(result).toEqual({
      "X-Test": "123",
      "Y-Header": "abc",
    });
  });

  it("should trim keys and values", () => {
    const input = "  X-Test  :   123   ";
    const result = parseCustomHeaders(input);
    expect(result).toEqual({ "X-Test": "123" });
  });

  it("should ignore empty lines", () => {
    const input = "X-Test: 123\n\n\nY-Header: abc\n";
    const result = parseCustomHeaders(input);
    expect(result).toEqual({
      "X-Test": "123",
      "Y-Header": "abc",
    });
  });

  it("should ignore malformed lines (missing colon)", () => {
    const input = "X-Test: 123\nMalformedLine\nY-Header: abc";
    const result = parseCustomHeaders(input);
    expect(result).toEqual({
      "X-Test": "123",
      "Y-Header": "abc",
    });
  });

  it("should handle multiple colons by splitting at the first one", () => {
    const input = "X-Test: value:with:colons";
    const result = parseCustomHeaders(input);
    expect(result).toEqual({ "X-Test": "value:with:colons" });
  });

  it("should return empty object for empty input", () => {
    expect(parseCustomHeaders("")).toEqual({});
    expect(parseCustomHeaders("   ")).toEqual({});
  });

  it("should handle undefined or null input gracefully", () => {
    expect(parseCustomHeaders(undefined as unknown as string)).toEqual({});
    expect(parseCustomHeaders(null as unknown as string)).toEqual({});
  });
});

describe("recoverTruncatedJson", () => {
  it("should return valid JSON unchanged", () => {
    expect(recoverTruncatedJson('{"a": 1}')).toBe('{"a": 1}');
  });

  it("should recover JSON missing one closing brace", () => {
    expect(recoverTruncatedJson('{"a": 1')).toBe('{"a": 1}');
  });

  it("should recover JSON missing multiple closing braces", () => {
    expect(recoverTruncatedJson('{"a": {"b": 2')).toBe('{"a": {"b": 2}}');
  });

  it("should not modify JSON that is already closed", () => {
    expect(recoverTruncatedJson('{"a": {"b": [1, 2]}}')).toBe(
      '{"a": {"b": [1, 2]}}',
    );
  });

  it("should handle strings containing braces without counting them", () => {
    expect(recoverTruncatedJson(`{"a": "hello}`)).toBe(`{"a": "hello}"}`);
  });

  it("should handle escaped quotes inside strings", () => {
    expect(recoverTruncatedJson(`{"a": "say \\"hi\\"`)).toBe(
      `{"a": "say \\"hi\\""}`,
    );
  });

  it("should return unchanged string for unclosed brackets", () => {
    // Unclosed brackets cannot be safely recovered
    expect(recoverTruncatedJson('{"a": [1, 2')).toBe('{"a": [1, 2');
  });

  it("should close unclosed string before closing braces", () => {
    expect(recoverTruncatedJson(`{"a": "hello}`)).toBe(`{"a": "hello}"}`);
  });

  it("should handle empty object missing closing brace", () => {
    expect(recoverTruncatedJson("{")).toBe("{}");
  });

  it("should handle deeply nested truncation", () => {
    expect(recoverTruncatedJson('{"a": {"b": {"c": 3')).toBe(
      '{"a": {"b": {"c": 3}}}',
    );
  });
});
