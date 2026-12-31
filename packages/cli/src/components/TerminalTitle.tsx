/**
 * 终端标签 / 窗口标题的驱动组件（不渲染任何东西，纯副作用）。
 *
 * 挂在 ChatProvider 里，读会话标题（/rename 的 customTitle）、会话主题（首条
 * 用户消息）与忙碌状态，算出完整的 `<前缀> <标题>` 交给
 * utils/terminalTitle.ts 写 OSC 0。拆成单独的叶子组件是为了让 960ms 的换帧
 * 只重渲染它自己，不带动整个聊天界面（照 CC 的 AnimatedTerminalTitle）。
 *
 * 与 CC 的对应关系：
 *  - 前缀：空闲 `✳`，忙碌在 `◐` / `◑` 间每 960ms 交替（CC 2.1.337 实际
 *    前缀；tmux/screen/zellij 里同 CC 保持静态 `✳`）；
 *  - 忙碌动画在等待确认（`isConfirmationVisible`）、/btw 浮层
 *    （`isBtwActive`）与减少动效（`prefersReducedMotion`）时停下，退回静态
 *    `✳` —— 前两条对齐 CC 的 isWaitingForApproval / 本地对话框，第三条是
 *    本仓 `prefersReducedMotion` 设置的一贯口径（CC 的标题动画不看这个键）；
 *  - `terminalTitleFromRename === false` 时忽略 customTitle，只用主题；
 *  - 卸载（退出 TUI）时清掉标题，`process.on("exit")` 在 utils 里兜底。
 */

import React, { useEffect, useState } from "react";
import { useChat } from "../contexts/useChat.js";
import { readCliSettings } from "../core/index.js";
import {
  clearTerminalTitle,
  composeTerminalTitle,
  isMultiplexedEnv,
  TITLE_ANIMATION_INTERVAL_MS,
  TITLE_BUSY_MARKS,
  writeTerminalTitle,
} from "../utils/terminalTitle.js";

export const TerminalTitle: React.FC = () => {
  const {
    customTitle,
    sessionTopic,
    isLoading,
    isCompacting,
    isConfirmationVisible,
    isBtwActive,
    prefersReducedMotion,
  } = useChat();

  // 与 prefersReducedMotion 同一层：启动读一次用户级 settings.json，缺省 true。
  const [terminalTitleFromRename] = useState(
    () => readCliSettings().terminalTitleFromRename !== false,
  );

  const busy =
    (isLoading || isCompacting) &&
    !isConfirmationVisible &&
    !isBtwActive &&
    !prefersReducedMotion;

  // 换帧只在这一帧组件里：960ms 的 tick 不会带着整个聊天界面重渲染。停下再开
  // 时从上次那一帧接着交替（与 CC 的 AnimatedTerminalTitle 相同，不额外复位）。
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      setFrame((previous) => (previous + 1) % TITLE_BUSY_MARKS.length);
    }, TITLE_ANIMATION_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [busy]);

  const title = composeTerminalTitle({
    ...(customTitle === undefined ? {} : { customTitle }),
    ...(sessionTopic === undefined ? {} : { topic: sessionTopic }),
    fromRename: terminalTitleFromRename,
    busy,
    frame,
    multiplexed: isMultiplexedEnv(),
  });

  useEffect(() => {
    writeTerminalTitle(title);
  }, [title]);

  // 退出 TUI（正常退出 / Ctrl+C / 信号触发 unmount）时把标题让回去；在 React
  // 树卸载时同步跑，不依赖 cli.tsx 之后才执行。
  useEffect(
    () => () => {
      clearTerminalTitle();
    },
    [],
  );

  return null;
};
