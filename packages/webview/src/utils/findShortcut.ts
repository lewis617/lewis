/**
 * ⌘/Ctrl+F —— 会话内查找条 / 文件面板查找条的快捷键判定。
 *
 * 只问「有没有 ctrl 或 meta」不够：macOS 上 Chromium 在 Ctrl/Cmd 在场时不对
 * Option 做字符转换，`Ctrl+Alt+F` 的 `key` 照样是 `"f"`，于是被当成 ⌘F 误触
 * 开查找条。这里要求 shift / alt 都不在，并按 `code` 认键位（中文输入法、非拉
 * 丁布局下 `key` 不是 `"f"`；纯 Option+F 的 `key` 是 `ƒ`）。
 *
 * 与 Claude Code Desktop 的快捷键匹配器同一条规则：四个修饰位精确相等（mac 的
 * ⌘F 绑定只有 meta，Windows/Linux 只有 ctrl）。我们保留 Ctrl / Cmd 任一（与 ⌘K
 * 搜索面板一致），但 shift / alt 必须为空 —— Shift+Cmd+F 已经归「文件面板」
 * （main/menu.ts 的 matchPanelToggleInput）。
 */
export function matchesFindShortcut(event: KeyboardEvent): boolean {
  // 输入法组合期（选词、上屏）的键不归快捷键：候选框里的 F 不该开查找条。
  if (event.isComposing || event.keyCode === 229) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  if (event.shiftKey || event.altKey) return false;
  return event.code === "KeyF";
}
