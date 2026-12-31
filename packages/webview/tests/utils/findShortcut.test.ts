/**
 * 查找条快捷键的判据（`matchesFindShortcut`）。
 *
 * 钉的是这几条：
 * - mac 的 ⌘F、Windows/Linux 的 Ctrl+F 照常命中；
 * - meta / ctrl 必须恰好一个：⌃⌘F 是 macOS 的全屏菜单 accelerator，当成 ⌘F 命
 *   中会 preventDefault 把它吞掉，全屏失灵只剩查找条；
 * - Shift / Alt 在场一律不算 —— `Ctrl+Alt+F`（mac 上 `key` 仍是 `"f"`）曾误触
 *   会话内查找，`Shift+Cmd+F` 归文件面板；
 * - 按 `code` 认键位：输入法/非拉丁布局把 `key` 变成别的字符时 ⌘F 仍要开查找条；
 * - 输入法组合期不抢键。
 */
import { describe, expect, it } from "vitest";
import { matchesFindShortcut } from "../../src/utils/findShortcut";

function keyEvent(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent("keydown", init);
}

describe("matchesFindShortcut", () => {
  it("mac 的 ⌘F 命中", () => {
    expect(
      matchesFindShortcut(keyEvent({ key: "f", code: "KeyF", metaKey: true })),
    ).toBe(true);
  });

  it("Windows/Linux 的 Ctrl+F 命中", () => {
    expect(
      matchesFindShortcut(
        keyEvent({ key: "f", code: "KeyF", ctrlKey: true }),
      ),
    ).toBe(true);
  });

  it("⌃⌘F 不算（mac 的全屏菜单 accelerator，命中会吞掉全屏）", () => {
    expect(
      matchesFindShortcut(
        keyEvent({
          key: "f",
          code: "KeyF",
          metaKey: true,
          ctrlKey: true,
        }),
      ),
    ).toBe(false);
  });

  it("Ctrl+Alt+F 不算（mac 上 key 仍是 f，正是误触来源）", () => {
    expect(
      matchesFindShortcut(
        keyEvent({
          key: "f",
          code: "KeyF",
          ctrlKey: true,
          altKey: true,
        }),
      ),
    ).toBe(false);
  });

  it("⌘+Alt+F 不算（纯 Option+F 的 key 是 ƒ，也不该命中）", () => {
    expect(
      matchesFindShortcut(
        keyEvent({
          key: "f",
          code: "KeyF",
          metaKey: true,
          altKey: true,
        }),
      ),
    ).toBe(false);
    expect(
      matchesFindShortcut(
        keyEvent({
          key: "ƒ",
          code: "KeyF",
          metaKey: true,
          altKey: true,
        }),
      ),
    ).toBe(false);
  });

  it("Shift+Cmd+F / Ctrl+Shift+F 不算（文件面板）", () => {
    expect(
      matchesFindShortcut(
        keyEvent({
          key: "F",
          code: "KeyF",
          metaKey: true,
          shiftKey: true,
        }),
      ),
    ).toBe(false);
    expect(
      matchesFindShortcut(
        keyEvent({
          key: "F",
          code: "KeyF",
          ctrlKey: true,
          shiftKey: true,
        }),
      ),
    ).toBe(false);
  });

  it("没有主修饰键的 F 不算", () => {
    expect(matchesFindShortcut(keyEvent({ key: "f", code: "KeyF" }))).toBe(
      false,
    );
  });

  it("按 code 认键位：输入法把 key 变成别的字符时 ⌘F 仍命中", () => {
    expect(
      matchesFindShortcut(
        keyEvent({ key: "Process", code: "KeyF", metaKey: true }),
      ),
    ).toBe(true);
    expect(
      matchesFindShortcut(keyEvent({ key: "f", code: "KeyD", metaKey: true })),
    ).toBe(false);
  });

  it("输入法组合期不抢键", () => {
    const composing = keyEvent({ key: "f", code: "KeyF", metaKey: true });
    Object.defineProperty(composing, "isComposing", { value: true });
    expect(matchesFindShortcut(composing)).toBe(false);
  });
});
