import { describe, expect, it } from "vitest";

import {
  REPLY_CHUNK_SIZE,
  chunkText,
  collapseWhitespace,
  describeCompactParams,
  describeToolInput,
  formatToolLine,
  parseToolParameters,
} from "../src/bridge/render.js";

describe("formatToolLine", () => {
  it("formats tool name and collapsed description", () => {
    expect(
      formatToolLine("Bash", JSON.stringify({ description: "  list   files\n now " })),
    ).toBe("**Bash** list files now");
  });

  it("omits description when missing or empty", () => {
    expect(formatToolLine("Read", JSON.stringify({ file_path: "/tmp/a" }))).toBe("**Read**");
    expect(formatToolLine("Read", JSON.stringify({ description: "   " }))).toBe("**Read**");
    expect(formatToolLine("Read", undefined)).toBe("**Read**");
    expect(formatToolLine("Read", "")).toBe("**Read**");
  });

  it("accepts object input and falls back to Tool when name is missing", () => {
    expect(formatToolLine(undefined, { description: "scan" })).toBe("**Tool** scan");
    expect(formatToolLine("  Bash ", { description: "ls" })).toBe("**Bash** ls");
  });

  it("does not include other params or compact json", () => {
    const line = formatToolLine(
      "Bash",
      JSON.stringify({ command: "rm -rf x", description: "clean build", timeout: 5000 }),
    );
    expect(line).toBe("**Bash** clean build");
    expect(line).not.toContain("rm -rf");
    expect(line).not.toContain("timeout");
  });

  it("prefers compactParams over the description argument", () => {
    expect(
      formatToolLine(
        "Read",
        JSON.stringify({ description: "from description" }),
        "src/a.ts:10-20",
      ),
    ).toBe("**Read** src/a.ts:10-20");
    // Tools without a description still get their compact summary.
    expect(
      formatToolLine("Edit", JSON.stringify({ file_path: "/tmp/a" }), "a.ts"),
    ).toBe("**Edit** a.ts");
  });

  it("collapses whitespace in compactParams", () => {
    expect(formatToolLine("Grep", "", "  find   foo\n in  bar ")).toBe(
      "**Grep** find foo in bar",
    );
    expect(describeCompactParams("  Sum   it\nup ")).toBe("Sum it up");
  });

  it("falls back to description when compactParams is missing or blank", () => {
    const params = JSON.stringify({ description: "  list   files " });
    expect(formatToolLine("Bash", params)).toBe("**Bash** list files");
    expect(formatToolLine("Bash", params, "")).toBe("**Bash** list files");
    expect(formatToolLine("Bash", params, "   ")).toBe("**Bash** list files");
    expect(formatToolLine("Bash", params, undefined)).toBe("**Bash** list files");
    expect(formatToolLine("Bash", params, 42)).toBe("**Bash** list files");
  });

  it("emits only the tool name when neither compactParams nor description exists", () => {
    expect(formatToolLine("Read", JSON.stringify({ file_path: "/tmp/a" }), "")).toBe(
      "**Read**",
    );
    expect(formatToolLine("Read", undefined, "   ")).toBe("**Read**");
  });
});

describe("parseToolParameters / describeToolInput", () => {
  it("parses object JSON only", () => {
    expect(parseToolParameters('{"description":"x"}')).toEqual({ description: "x" });
    expect(parseToolParameters("")).toBeUndefined();
    expect(parseToolParameters("not json")).toBeUndefined();
    expect(parseToolParameters("[1,2]")).toBeUndefined();
    expect(parseToolParameters("42")).toBeUndefined();
  });

  it("collapses whitespace and rejects non-string descriptions", () => {
    expect(collapseWhitespace(" a\n b\t c ")).toBe("a b c");
    expect(describeToolInput({ description: 42 })).toBe("");
    expect(describeToolInput(null)).toBe("");
  });

  it("normalizes compactParams strings and rejects non-strings", () => {
    expect(describeCompactParams("  a\n b\t c ")).toBe("a b c");
    expect(describeCompactParams(undefined)).toBe("");
    expect(describeCompactParams(42)).toBe("");
    expect(describeCompactParams("   ")).toBe("");
  });
});

describe("chunkText", () => {
  it("uses 3500-character chunks", () => {
    expect(REPLY_CHUNK_SIZE).toBe(3500);
    const text = "a".repeat(3500) + "b".repeat(10);
    const chunks = chunkText(text);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(3500);
    expect(chunks[1]).toBe("b".repeat(10));
    expect(chunks.join("")).toBe(text);
  });

  it("returns one chunk for short and empty text", () => {
    expect(chunkText("short")).toEqual(["short"]);
    expect(chunkText("")).toEqual([""]);
  });
});
