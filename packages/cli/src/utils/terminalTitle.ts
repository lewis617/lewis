/**
 * 终端标签 / 窗口标题（OSC 0 设置标题 + 图标）。
 *
 * 口径对齐 Claude Code（2.1.337 缓存里 `ui.title` 链 + `cc-plugin-title-mark`，
 * 以及旧源码快照 `src/screens/REPL.tsx` 的 `AnimatedTerminalTitle`；两版只在
 * 忙碌标记上不同：快照用 `⠂`/`⠐`，2.1.337 实际用 `◐`/`◑`，这里按新版）：
 *
 *  - 序列：`\x1b]0;标题\x07`（OSC 0 = 同时设窗口标题与图标名）。kitty 家族用
 *    ST 结尾（`\x1b\\`），其余用 BEL —— 与 CC 的 OSC 构造一致。写入前先剥掉
 *    ANSI / 控制字符，不然正文里的 BEL / ESC 会把序列当场截断。
 *  - 标题形状：`<前缀> <标题文本>`。前缀是状态标记：空闲是静态的 `✳`，忙碌时
 *    在 `◐` / `◑` 之间每 960ms 交替（与 CC 2.1.337 的 `cc-plugin-title-mark`
 *    一致；旧快照的 `⠂`/`⠐` 已换成新版实际用的 `◐`/`◑`）。在 tmux / screen /
 *    zellij（`TMUX` / `STY` / `ZELLIJ`）里忙碌时也保持静态 `✳`（CC 的
 *    `isMultiplexed` 口径）。没有会话标题也没有用户消息时文本回退到产品名
 *    （CC 是 "Claude Code"，lewis 是 "lewis"）。
 *  - 标题文本优先级：用户命名的会话标题（/rename，受 `terminalTitleFromRename`
 *    控制）> 首条用户消息（会话主题）> 产品名。CC 的层级里还有 agentTitle /
 *    Haiku 一次性生成的 aiSessionTitle；lewis 没有 Haiku 标题生成，也没有命名
 *    subagent 标题，等价位就是「首条用户消息」这一档。
 *  - 开关：`LEWIS_DISABLE_TERMINAL_TITLE` 为真（`1`/`true`/`yes`/`on`）时
 *    完全不碰标题 —— 不写，退出时也不清（与 CC 一致，用户显式选择了退出不管）。
 *  - 静默：非 TTY / `-p` / `--print` / `--daemon` 一律不写（utils/interactiveTty.ts）。
 *  - 平台：macOS Terminal.app、iTerm2、Windows Terminal、Kitty、WezTerm 等都认
 *    OSC 0。Windows 上额外写 `process.title`（经典 conhost 不认 OSC），并在
 *    VT 终端（Windows Terminal / mintty / VS Code 等）同时写 OSC 0，让标签页
 *    标题也跟着变；Git Bash（mintty）只认 OSC，这条同时覆盖它。
 *  - 退出清理：组件卸载（正常退出 / Ctrl+C / 信号）与 `process.on("exit")` 兜底
 *    都写空标题 `\x1b]0;\x07`（kitty 用 ST），win32 再把 process.title 复位成
 *    空串。只在真的写上去过（`applied`）时才清，且只用同步写（exit 钩子里
 *    stdout 的缓冲写可能来不及 flush）。
 */

import { writeSync } from "node:fs";
import type { Message } from "../core/types/index.js";
import { findFirstUserText } from "../core/utils/messageOperations.js";
import { interactiveStdoutAvailable } from "./interactiveTty.js";

/** 标题回退文本（没有会话标题/主题时显示的产品名）。 */
export const TERMINAL_TITLE_APP_NAME = "lewis";

/** 空闲时的静态前缀（与 CC 的 TITLE_STATIC_PREFIX 一致）。 */
export const TITLE_STATIC_PREFIX = "✳";

/** 忙碌时的交替前缀（CC 2.1.337 cc-plugin-title-mark 的 \u25D0 / \u25D1）。 */
export const TITLE_BUSY_MARKS = ["◐", "◑"] as const;

/** 忙碌前缀的换帧间隔（毫秒，与 CC 一致）。 */
export const TITLE_ANIMATION_INTERVAL_MS = 960;

/** 会话主题（首条用户消息）的截断长度：与 webview 的会话标签同口径。 */
export const TOPIC_TITLE_MAX_CHARS = 30;

/** 用户命名标题的字符上限（防一条超长标题撑爆标签页）。 */
export const CUSTOM_TITLE_MAX_CHARS = 160;

/** 关闭终端标题的环境变量（CC: `CLAUDE_CODE_DISABLE_TERMINAL_TITLE`）。 */
export const TERMINAL_TITLE_DISABLE_ENV = "LEWIS_DISABLE_TERMINAL_TITLE";

const TRUTHY = ["1", "true", "yes", "on"];

/** `LEWIS_DISABLE_TERMINAL_TITLE` 是否为真（词汇表同 CC 的 isEnvTruthy）。 */
export function isTerminalTitleDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[TERMINAL_TITLE_DISABLE_ENV];
  if (raw === undefined) return false;
  return TRUTHY.includes(raw.trim().toLowerCase());
}

/** 是否跑在终端复用器里（CC 的 isMultiplexed：忙碌时不再换帧，保持静态 `✳`）。 */
export function isMultiplexedEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.TMUX || env.STY || env.ZELLIJ);
}

/** C0 + DEL + C1 控制字符（含 BEL 与 ESC）。 */
function isControlChar(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    codePoint === 0x7f ||
    (codePoint >= 0x80 && codePoint <= 0x9f)
  );
}

// ESC / BEL 动态拼出来（与 core/utils/stringUtils.ts 的 stripAnsiColors 同一
// 做法）：字面控制字符写进正则会被 no-control-regex 拦下。
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
/** 完整的 OSC 序列（如嵌入的终端超链接）与 CSI 序列。 */
const OSC_SEQUENCE_RE = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  "g",
);
const CSI_SEQUENCE_RE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");

/**
 * 标题文本压平：先剥掉 ANSI 序列，再把控制字符换成空格、空白折叠成单个空格、
 * 去首尾空白。标题必须是单行纯文本。
 */
export function flattenTitleText(text: string): string {
  return Array.from(
    text.replace(OSC_SEQUENCE_RE, "").replace(CSI_SEQUENCE_RE, ""),
  )
    .map((char) => (isControlChar(char.codePointAt(0) ?? 0) ? " " : char))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/** 压平 + 按码点截断（超长用 `…` 收尾）。 */
export function sanitizeTitleText(
  text: string,
  max: number = CUSTOM_TITLE_MAX_CHARS,
): string {
  const flat = flattenTitleText(text);
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * 首条用户消息 → 会话主题标题（与 webview `formatSessionLabel` 同一截断：
 * 压平后超过 30 个字符就截断加 `...`）。
 */
export function topicTitleFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const flat = flattenTitleText(text);
  if (!flat) return undefined;
  const chars = Array.from(flat);
  return chars.length > TOPIC_TITLE_MAX_CHARS
    ? `${chars.slice(0, TOPIC_TITLE_MAX_CHARS).join("")}...`
    : flat;
}

/** 消息列表 → 会话主题标题（跳过 `isMeta` 的隐藏消息）。 */
export function firstUserTopicTitle(
  messages: readonly Message[],
): string | undefined {
  return topicTitleFromText(findFirstUserText(messages));
}

/** kitty 家族只认 ST（`ESC \\`）结尾的 OSC；其余终端用 BEL。 */
function titleTerminator(env: Record<string, string | undefined>): string {
  const isKitty =
    env.TERM?.includes("kitty") === true || env.KITTY_WINDOW_ID !== undefined;
  return isKitty ? "\x1b\\" : "\x07";
}

/** 设置标题的 OSC 0 序列（title 须已清洗）。 */
export function buildTitleOsc(
  title: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return `\x1b]0;${title}${titleTerminator(env)}`;
}

/** 清空标题的 OSC 0 序列（与 CC 的 CLEAR_TERMINAL_TITLE 等价）。 */
export function buildClearTitleOsc(
  env: Record<string, string | undefined> = process.env,
): string {
  return `\x1b]0;${titleTerminator(env)}`;
}

/** Windows 上哪些终端认 OSC 0（经典 conhost 不认，只能靠 process.title）。 */
export function supportsWindowsOsc(
  env: Record<string, string | undefined>,
): boolean {
  const termProgram = env.TERM_PROGRAM?.trim() ?? "";
  if (
    termProgram === "vscode" ||
    termProgram === "mintty" ||
    termProgram === "WezTerm" ||
    termProgram === "iTerm.app"
  ) {
    return true;
  }
  if (env.WT_SESSION !== undefined) return true;
  return /xterm|kitty|vte|rxvt|screen|tmux/i.test(env.TERM ?? "");
}

export interface ComposeTerminalTitleParts {
  /** 用户命名的会话标题（/rename）。 */
  customTitle?: string;
  /** 首条用户消息原文（会话主题）；接 `findFirstUserText` 的结果。 */
  topic?: string;
  /** settings.json 顶层 `terminalTitleFromRename`（缺省 true）。 */
  fromRename?: boolean;
  /** 是否处于忙碌状态（驱动前缀动画）。 */
  busy?: boolean;
  /** 忙碌前缀当前帧下标。 */
  frame?: number;
  /** 是否在 tmux/screen/zellij 里（忙碌时保持静态 `✳`，同 CC）。 */
  multiplexed?: boolean;
}

/**
 * 拼出写入 OSC 的完整标题：`<前缀> <文本>`。
 *
 * `fromRename === false` 时忽略 `customTitle`（照 CC 的
 * `terminalTitleFromRename`），退回主题 / 产品名。
 */
export function composeTerminalTitle(
  parts: ComposeTerminalTitleParts,
): string {
  const custom =
    parts.fromRename === false
      ? ""
      : sanitizeTitleText(parts.customTitle ?? "", CUSTOM_TITLE_MAX_CHARS);
  const topic = topicTitleFromText(parts.topic) ?? "";
  const text = custom || topic || TERMINAL_TITLE_APP_NAME;
  const marks = TITLE_BUSY_MARKS;
  const animate = parts.busy === true && parts.multiplexed !== true;
  const mark = animate
    ? (marks[(parts.frame ?? 0) % marks.length] ?? TITLE_STATIC_PREFIX)
    : TITLE_STATIC_PREFIX;
  return `${mark} ${text}`;
}

/** 写入目标（与 terminalNotify 一样只要求 write）。 */
export interface TitleStdout {
  write: (chunk: string) => unknown;
}

/** 可注入依赖：生产走缺省，测试注入替代品。 */
export interface TerminalTitleDeps {
  stdout?: TitleStdout;
  env?: Record<string, string | undefined>;
  argv?: readonly string[];
  isTTY?: boolean;
  platform?: NodeJS.Platform;
  /** win32 上改控制台标题；缺省写 `process.title`。 */
  setProcessTitle?: (title: string) => void;
  /** 退出兜底的同步写；缺省用 `fs.writeSync`。 */
  writeSync?: (fd: number, chunk: string) => void;
  /**
   * 注册退出兜底；缺省（且未注入 stdout 时）挂 `process.on("exit")`。
   * 注入了 stdout 的测试写入器默认不挂进程钩子。
   */
  registerExitCleanup?: (cleanup: () => void) => void;
}

export interface TerminalTitleWriter {
  /** 设置标题，返回是否真的写出了字节。 */
  setTitle: (title: string) => boolean;
  /** 清掉自己写上去的标题，返回是否真的清了。 */
  clear: () => boolean;
}

/**
 * 创建一个标题写入器，自己记「是否写过标题 / 是否写过 OSC」。
 *
 * 状态放进实例而不是模块级，是为了测试能各起一个互不串味；生产用模块底部
 * 那一个单例（同一个进程只有一条终端标题）。
 */
export function createTerminalTitleWriter(
  deps: TerminalTitleDeps = {},
): TerminalTitleWriter {
  let applied = false;
  let oscApplied = false;
  let exitCleanupInstalled = false;

  const resolveEnv = () => deps.env ?? process.env;
  const resolvePlatform = () => deps.platform ?? process.platform;
  const resolveStdout = () => deps.stdout ?? process.stdout;
  const setProcessTitle =
    deps.setProcessTitle ??
    ((title: string) => {
      process.title = title;
    });

  const ensureExitCleanup = (): void => {
    if (exitCleanupInstalled) return;
    exitCleanupInstalled = true;
    const handler = (): void => {
      if (!applied) return;
      const env = resolveEnv();
      if (isTerminalTitleDisabled(env)) return;
      const platform = resolvePlatform();
      const sync =
        deps.writeSync ??
        ((fd: number, chunk: string) => {
          writeSync(fd, chunk);
        });
      try {
        if (platform === "win32") {
          setProcessTitle("");
          if (oscApplied) sync(1, buildClearTitleOsc(env));
        } else if (oscApplied) {
          sync(1, buildClearTitleOsc(env));
        }
      } catch {
        // 终端可能已经没了（SIGHUP 之后），退出时忽略写失败。
      }
      applied = false;
      oscApplied = false;
    };
    if (deps.registerExitCleanup) {
      deps.registerExitCleanup(handler);
    } else if (deps.stdout === undefined && deps.setProcessTitle === undefined) {
      process.on("exit", handler);
    }
  };

  const setTitle = (rawTitle: string): boolean => {
    const env = resolveEnv();
    // 禁用就是完全不碰终端标题：不写，退出时也不清（与 CC 一致）。
    if (isTerminalTitleDisabled(env)) return false;
    if (
      !interactiveStdoutAvailable({
        ...(deps.isTTY === undefined ? {} : { isTTY: deps.isTTY }),
        ...(deps.argv === undefined ? {} : { argv: deps.argv }),
      })
    ) {
      return false;
    }
    const clean = sanitizeTitleText(rawTitle);
    if (clean === "") return false;

    const platform = resolvePlatform();
    const isWindows = platform === "win32";
    const useOsc = !isWindows || supportsWindowsOsc(env);
    try {
      if (isWindows) setProcessTitle(clean);
      if (useOsc) resolveStdout().write(buildTitleOsc(clean, env));
    } catch {
      // stdout 不可写（已关闭的管道等）：标题写不出去不该影响主流程。
      return false;
    }
    applied = true;
    oscApplied = useOsc;
    ensureExitCleanup();
    return true;
  };

  const clear = (): boolean => {
    if (!applied) return false;
    const env = resolveEnv();
    if (isTerminalTitleDisabled(env)) return false;
    const platform = resolvePlatform();
    try {
      if (platform === "win32") setProcessTitle("");
      if (oscApplied) resolveStdout().write(buildClearTitleOsc(env));
    } catch {
      // 终端已经没了：清不掉也不该影响退出。
    }
    applied = false;
    oscApplied = false;
    return true;
  };

  return { setTitle, clear };
}

const processWriter = createTerminalTitleWriter();

/** 给当前进程的终端设标题（组件 / cli 入口用这个单例）。 */
export function writeTerminalTitle(title: string): boolean {
  return processWriter.setTitle(title);
}

/** 清掉当前进程写上去的标题（幂等；没写过时是 no-op）。 */
export function clearTerminalTitle(): boolean {
  return processWriter.clear();
}
