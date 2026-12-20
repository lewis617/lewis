import { describe, expect, it } from "vitest";
import {
  SessionConsumers,
  baseConsumersOf,
  isSessionConsumerKind,
} from "@core/services/sessionConsumers.js";

describe("session consumers", () => {
  it("derives base consumers from the host entrypoint or explicit surfaces", () => {
    expect(baseConsumersOf("desktop")).toEqual(["desktop"]);
    expect(baseConsumersOf("vscode")).toEqual(["vscode"]);
    expect(baseConsumersOf("jetbrains")).toEqual(["vscode"]);
    expect(baseConsumersOf("cli", ["terminal"])).toEqual(["terminal"]);
    expect(baseConsumersOf("desktop", ["terminal", "desktop"])).toEqual([
      "terminal",
      "desktop",
    ]);
  });

  it("narrows known kinds and no longer accepts remote-page", () => {
    expect(isSessionConsumerKind("terminal")).toBe(true);
    expect(isSessionConsumerKind("desktop")).toBe(true);
    expect(isSessionConsumerKind("vscode")).toBe(true);
    expect(isSessionConsumerKind("remote-page")).toBe(false);
    expect(isSessionConsumerKind("unknown")).toBe(false);
  });

  it("tracks attached consumers and whether anything can render rich content", () => {
    const terminal = new SessionConsumers(["terminal"]);
    expect(terminal.hasRenderable()).toBe(false);
    expect(terminal.setAttached(["desktop"])).toBe(true);
    expect(terminal.current()).toEqual(["terminal", "desktop"]);
    expect(terminal.hasRenderable()).toBe(true);
    expect(terminal.setAttached(["desktop"])).toBe(false);
  });
});
