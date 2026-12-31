/**
 * ⌘/Ctrl+F —— 会话内查找条 / 文件面板查找条的快捷键判定。
 *
 * 修饰键按「主修饰键恰好一个」匹配，与 Claude Code Desktop 的快捷键匹配器同一
 * 条规则：binding 只声明一个主修饰键，四个修饰位精确相等（CC 的 open_find 在 mac
 * 是 `{key:"f", meta:true}`，Windows/Linux 是 ctrl）。所以这里 meta / ctrl 互斥，
 * shift / alt 必须为空 —— Shift+Cmd+F 已经归「文件面板」（main/menu.ts 的
 * matchPanelToggleInput），mac 上 Ctrl+Alt+F 的 `key` 照样是 `"f"`、不排掉会误触。
 *
 * 为什么 meta+ctrl 同时按不算：macOS 的进入/退出全屏是 ⌃⌘F，它同时是应用菜单
 * `togglefullscreen`（视图菜单）的 accelerator。渲染端 keydown 一旦把它当 ⌘F
 * 命中并 `preventDefault()`，菜单 accelerator 会被一起吞掉 —— 全屏失灵，只剩查
 * 找条弹出来。
 *
 * 按 `code` 认键位：中文输入法、非拉丁布局下 `key` 不是 `"f"`（纯 Option+F 的
 * `key` 是 `ƒ`）。
 */
export function matchesFindShortcut(event: KeyboardEvent): boolean {
  // 输入法组合期（选词、上屏）的键不归快捷键：候选框里的 F 不该开查找条。
  if (event.isComposing || event.keyCode === 229) return false;
  // meta / ctrl 必须恰好一个：两个都在是 ⌃⌘F（mac 的全屏菜单 accelerator）。
  if (event.metaKey === event.ctrlKey) return false;
  if (event.shiftKey || event.altKey) return false;
  return event.code === "KeyF";
}
