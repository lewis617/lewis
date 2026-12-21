/**
 * 终端系统通知通道（settings.json 顶层 `preferredNotifChannel`）的取值判定。
 *
 * 五个取值照 Claude Code 的同名设置：`auto`（缺省，按环境认终端）、`iterm2`、
 * `iterm2_with_bell`、`terminal_bell`、`notifications_disabled`。没写这个键、
 * 或写了认不出的值，都按 `auto` 生效 —— 判定的唯一入口就是这里的
 * `asPreferredNotifChannel`，别在宿主各自再写一份白名单。
 *
 * 本模块必须保持零依赖（只允许 type import）。
 */
import type { PreferredNotifChannel } from "../types/configuration.js";

/** 取值白名单，顺序即文档里列的顺序。 */
export const PREFERRED_NOTIF_CHANNELS: readonly PreferredNotifChannel[] = [
  "auto",
  "iterm2",
  "iterm2_with_bell",
  "terminal_bell",
  "notifications_disabled",
];

/** 缺省档：按环境认终端。 */
export const DEFAULT_PREFERRED_NOTIF_CHANNEL: PreferredNotifChannel = "auto";

/** 只认白名单里的取值；其它一律当作没设置（照 `asViewMode` 的口径）。 */
export function asPreferredNotifChannel(
  raw: unknown,
): PreferredNotifChannel | undefined {
  return PREFERRED_NOTIF_CHANNELS.includes(raw as PreferredNotifChannel)
    ? (raw as PreferredNotifChannel)
    : undefined;
}
