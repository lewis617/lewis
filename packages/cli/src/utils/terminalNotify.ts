/**
 * 终端系统通知（macOS iTerm2 / Windows Terminal 弹一条系统通知）。
 *
 * 什么时候发由调用点决定（本轮结束 / 需要确认 / 提问）；这里只管「怎么让终端
 * 弹出来」：用终端自己的转义序列，不拉起任何外部程序。
 *
 *   OSC 9    \x1b]9;消息\x07              iTerm2 / WezTerm
 *   OSC 777  \x1b]777;notify;标题;正文\x07  Windows Terminal / Konsole / VTE
 *   BEL      \x07                         其它终端（老终端也认的唯一信号）
 *
 * 写入目标与剪贴板的 OSC 52 相同（`process.stdout.write`，见 utils/clipboard.ts）：
 * 序列零宽、不占列，不影响 Ink 的行计数，插在两帧之间也不会弄坏重绘。
 *
 * 不该发的时候一律不发：
 *  - stdout 不是 TTY（管道 / 重定向）：没有终端在看，序列只会变成脏字节；
 *  - print 模式（`-p` / `--print`）：stdout 属于结构化输出，print 层装的 stdout
 *    守卫还会把非 JSON 行整行转去 stderr；
 *  - daemon 进程（`--daemon`）：没有终端在看着它。
 */

import { DEFAULT_PREFERRED_NOTIF_CHANNEL } from "../core/constants/notifChannel.js";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  EDIT_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  WRITE_TOOL_NAME,
  isShellToolName,
} from "../core/constants/tools.js";
import type { PreferredNotifChannel } from "../core/types/configuration.js";

/** 终端认哪种序列。 */
export type NotifTransport = "osc9" | "osc777" | "bell";

/** 通知类别：与桌面端同一套三分法。 */
export type NotifKind = "permission" | "question" | "idle";

/** OSC 777 的标题段；OSC 9 的正文前缀也用它。 */
export const NOTIF_TITLE = "lewis";

/** 正文上限（按码点数）。桌面端 oneLine 的 120 加上类别前缀还留有余量。 */
export const NOTIF_BODY_MAX = 200;

/** 「本轮结束」的两句正文（与桌面端同一口径：有没有出错分两句）。 */
export const IDLE_TURN_COMPLETED_BODY = "本轮已完成";
export const IDLE_TURN_ERROR_BODY = "任务出错，需要你查看";

/** C0 + DEL + C1 控制字符（含 BEL 与 ESC）：正文里出现会把序列提前截断。 */
function isControlChar(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    codePoint === 0x7f ||
    (codePoint >= 0x80 && codePoint <= 0x9f)
  );
}

/**
 * 正文清洗：控制字符换成空格、空白折叠成单个空格、去首尾空白，超长截断。
 *
 * 不洗的话，一条带 BEL 的命令（`printf '\a'`）会把 OSC 序列当场截断，终端随后
 * 把剩下的正文当普通文本打在屏幕上。
 */
export function sanitizeNotifText(
  text: string,
  max: number = NOTIF_BODY_MAX,
): string {
  const flat = Array.from(text)
    .map((char) => (isControlChar(char.codePointAt(0) ?? 0) ? " " : char))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * 按环境认终端。
 *
 * 只看进程环境（不 spawn、不探 TTY）：认不出就回退 BEL —— 响铃是唯一到处都认的
 * 信号。认错了的代价也只是终端忽略这段 OSC 序列，不会显示成乱码。
 */
export function detectNotifTransport(
  env: Record<string, string | undefined> = process.env,
): NotifTransport {
  const termProgram = env.TERM_PROGRAM?.trim();
  if (termProgram === "iTerm.app" || termProgram === "WezTerm") return "osc9";
  // Windows Terminal 靠 WT_SESSION 认出；Konsole / VTE（gnome-terminal 等）认
  // OSC 777，靠它们自己的版本变量认。
  if (env.WT_SESSION || env.KONSOLE_VERSION || env.VTE_VERSION) return "osc777";
  return "bell";
}

/**
 * 设置档 → 这次要写的通道（空数组 = 一条都不写）。
 *
 * 只有 `auto` 走终端探测：其余档是用户明确点的，环境认不出也照写（终端不认就
 * 忽略）；`iterm2_with_bell` 多响一次铃，兜住「通知横幅被系统关掉了」。
 */
export function resolveNotifTransports(
  preference: PreferredNotifChannel,
  env: Record<string, string | undefined> = process.env,
): NotifTransport[] {
  switch (preference) {
    case "notifications_disabled":
      return [];
    case "terminal_bell":
      return ["bell"];
    case "iterm2":
      return ["osc9"];
    case "iterm2_with_bell":
      return ["osc9", "bell"];
    default:
      return [detectNotifTransport(env)];
  }
}

/** 一条通道对应的字节（标题/正文由调用方洗过）。 */
export function buildNotifPayload(
  transport: NotifTransport,
  title: string,
  body: string,
): string {
  switch (transport) {
    case "osc9":
      return `\x1b]9;${title}: ${body}\x07`;
    case "osc777":
      return `\x1b]777;notify;${title};${body}\x07`;
    case "bell":
      return "\x07";
  }
}

/** print 模式与 daemon 进程的开关：这两种形态下 stdout 不属于交互 UI。 */
function isNonInteractiveArg(arg: string): boolean {
  return (
    arg === "-p" ||
    arg === "--print" ||
    arg.startsWith("--print=") ||
    arg === "--daemon" ||
    arg.startsWith("--daemon=")
  );
}

/** 这一次调用该不该闭嘴。 */
export function terminalNotifySuppressed(
  options: {
    isTTY?: boolean;
    argv?: readonly string[];
  } = {},
): boolean {
  const isTTY = options.isTTY ?? process.stdout.isTTY === true;
  if (!isTTY) return true;
  const argv = options.argv ?? process.argv;
  return argv.some(isNonInteractiveArg);
}

/** 调用方可注入的依赖（测试注入用；生产一律走缺省）。 */
export interface TerminalNotifyDeps {
  /** 写入目标；缺省 `process.stdout`。 */
  stdout?: { write: (chunk: string) => unknown };
  env?: Record<string, string | undefined>;
  argv?: readonly string[];
  /** `settings.json` 的 `preferredNotifChannel`；缺省 `auto`。 */
  preference?: PreferredNotifChannel;
  isTTY?: boolean;
}

/**
 * 发一条终端通知。返回是否真的写出了字节（没有终端 / 被设置关掉时是 `false`）。
 *
 * 所有通道的序列合成**一次**写入：分两次写会给 Ink 的重绘留出插进两次写之间的
 * 机会，把 OSC 序列劈成两半。
 */
export function notifyTerminal(
  body: string,
  deps: TerminalNotifyDeps = {},
): boolean {
  if (
    terminalNotifySuppressed({
      ...(deps.isTTY === undefined ? {} : { isTTY: deps.isTTY }),
      ...(deps.argv === undefined ? {} : { argv: deps.argv }),
    })
  ) {
    return false;
  }

  const transports = resolveNotifTransports(
    deps.preference ?? DEFAULT_PREFERRED_NOTIF_CHANNEL,
    deps.env ?? process.env,
  );
  if (transports.length === 0) return false;

  const safeTitle = sanitizeNotifText(NOTIF_TITLE, 40);
  const safeBody = sanitizeNotifText(body);
  if (safeBody === "") return false;

  const payload = transports
    .map((transport) => buildNotifPayload(transport, safeTitle, safeBody))
    .join("");

  const stdout = deps.stdout ?? process.stdout;
  try {
    stdout.write(payload);
    return true;
  } catch {
    // stdout 不可写（已关闭的管道等）：通知发不出去不该影响主流程。
    return false;
  }
}

/** 待确认请求的类别名（照桌面端同一套中文文案）。 */
function confirmationLabel(toolName: string): string {
  if (toolName === EDIT_TOOL_NAME || toolName === WRITE_TOOL_NAME) {
    return "代码修改待确认";
  }
  if (isShellToolName(toolName)) return "命令执行待确认";
  if (
    toolName === EXIT_PLAN_MODE_TOOL_NAME ||
    toolName === ENTER_PLAN_MODE_TOOL_NAME
  ) {
    return "计划待确认";
  }
  return "操作待确认";
}

/**
 * 确认框的一句话摘要：只取最要紧的那一段（命令首行 / 文件路径 / 第一个问题），
 * 压成一行并截断 —— 整段 command 或整个 diff 不该进系统通知。
 */
export function confirmationDetail(
  toolName: string,
  toolInput?: Record<string, unknown>,
): string {
  const input = toolInput ?? {};
  let detail: unknown;
  if (toolName === ASK_USER_QUESTION_TOOL_NAME) {
    const questions = input.questions;
    const first = Array.isArray(questions)
      ? (questions[0] as { question?: unknown } | undefined)
      : undefined;
    detail = first?.question;
  } else if (isShellToolName(toolName)) {
    detail =
      typeof input.command === "string"
        ? input.command.split("\n")[0]
        : undefined;
  } else if (toolName === EDIT_TOOL_NAME || toolName === WRITE_TOOL_NAME) {
    detail = input.file_path;
  }
  return typeof detail === "string" ? sanitizeNotifText(detail, 120) : "";
}

/**
 * 待确认请求 → 通知类别与正文。
 *
 * 「提问」（AskUserQuestion）与「权限」是两个类别，文案分开写：桌面端的通知
 * 分级与文案都按这个类别分（packages/desktop/src/main/host/domains/permissions.ts）。
 */
export function describeConfirmationRequest(
  toolName: string,
  toolInput?: Record<string, unknown>,
): { kind: Exclude<NotifKind, "idle">; body: string } {
  if (toolName === ASK_USER_QUESTION_TOOL_NAME) {
    const detail = confirmationDetail(toolName, toolInput);
    return {
      kind: "question",
      body: detail ? `问题待回答：${detail}` : "问题待回答",
    };
  }
  const label = confirmationLabel(toolName);
  const detail = confirmationDetail(toolName, toolInput);
  return {
    kind: "permission",
    body: detail ? `${label}：${detail}` : label,
  };
}
