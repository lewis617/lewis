import { describe, expect, it } from "vitest";
import {
  InvalidMessageWindowError,
  normalizeMessageWindow,
} from "../../src/stdio/messageWindow.js";

describe("normalizeMessageWindow", () => {
  it("returns undefined when no window was requested", () => {
    expect(normalizeMessageWindow()).toBeUndefined();
    expect(normalizeMessageWindow({})).toBeUndefined();
  });

  it("keeps valid single-anchor windows", () => {
    expect(normalizeMessageWindow({ limit: 50 })).toEqual({ limit: 50 });
    expect(normalizeMessageWindow({ before: "m1", limit: 10 })).toEqual({
      before: "m1",
      limit: 10,
    });
    expect(normalizeMessageWindow({ from: "m2", limit: 20 })).toEqual({
      from: "m2",
      limit: 20,
    });
    expect(normalizeMessageWindow({ since: "m3" })).toEqual({ since: "m3" });
  });

  it("rejects malformed limits and mutually exclusive anchors", () => {
    for (const badLimit of [0, -1, 1.5, Number.NaN]) {
      expect(() => normalizeMessageWindow({ limit: badLimit })).toThrow(
        InvalidMessageWindowError,
      );
    }
    expect(() =>
      normalizeMessageWindow({ since: "a", before: "b" }),
    ).toThrow(InvalidMessageWindowError);
    expect(() =>
      normalizeMessageWindow({ from: "a", before: "b" }),
    ).toThrow(InvalidMessageWindowError);
    expect(() =>
      normalizeMessageWindow({ from: "a", since: "b" }),
    ).toThrow(InvalidMessageWindowError);
  });
});
