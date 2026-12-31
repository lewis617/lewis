import { describe, it, expect, vi } from "vitest";
import type { Message } from "../../src/core/types/index.js";
import {
  TERMINAL_TITLE_APP_NAME,
  TERMINAL_TITLE_DISABLE_ENV,
  TITLE_ANIMATION_INTERVAL_MS,
  TITLE_BUSY_MARKS,
  TITLE_STATIC_PREFIX,
  TOPIC_TITLE_MAX_CHARS,
  buildClearTitleOsc,
  buildTitleOsc,
  composeTerminalTitle,
  createTerminalTitleWriter,
  firstUserTopicTitle,
  flattenTitleText,
  isMultiplexedEnv,
  isTerminalTitleDisabled,
  sanitizeTitleText,
  supportsWindowsOsc,
  topicTitleFromText,
} from "../../src/utils/terminalTitle.js";

const ESC = "\x1b";
const BEL = "\x07";
const ST = "\x1b\\";

function fakeStdout() {
  return { write: vi.fn() };
}

function userMessage(content: string, options: { isMeta?: boolean } = {}) {
  return {
    id: "m1",
    role: "user",
    timestamp: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", content }],
    ...(options.isMeta ? { isMeta: true } : {}),
  } as unknown as Message;
}

describe("terminalTitle / 标题构成", () => {
  it("空闲时用静态前缀 ✳，没有标题时回退到产品名", () => {
    expect(composeTerminalTitle({})).toBe(`${TITLE_STATIC_PREFIX} lewis`);
    expect(TERMINAL_TITLE_APP_NAME).toBe("lewis");
  });

  it("会话主题（首条用户消息）成为标题文本", () => {
    expect(composeTerminalTitle({ topic: "修复登录 bug" })).toBe(
      "✳ 修复登录 bug",
    );
  });

  it("用户命名的标题压过会话主题", () => {
    expect(
      composeTerminalTitle({ customTitle: "My session", topic: "修复登录 bug" }),
    ).toBe("✳ My session");
  });

  it("terminalTitleFromRename=false 时忽略 /rename 标题，退回主题或产品名", () => {
    expect(
      composeTerminalTitle({
        customTitle: "My session",
        topic: "修复登录 bug",
        fromRename: false,
      }),
    ).toBe("✳ 修复登录 bug");
    expect(
      composeTerminalTitle({ customTitle: "My session", fromRename: false }),
    ).toBe("✳ lewis");
  });

  it("忙碌时前缀在 ◐ / ◑ 间交替（CC 2.1.337 实际标记）", () => {
    expect(TITLE_BUSY_MARKS).toEqual(["◐", "◑"]);
    expect(TITLE_ANIMATION_INTERVAL_MS).toBe(960);
    expect(composeTerminalTitle({ busy: true, frame: 0 })).toBe("◐ lewis");
    expect(composeTerminalTitle({ busy: true, frame: 1 })).toBe("◑ lewis");
    expect(composeTerminalTitle({ busy: true, frame: 2 })).toBe("◐ lewis");
    // 空闲时无论 frame 是多少都用静态前缀
    expect(composeTerminalTitle({ busy: false, frame: 1 })).toBe("✳ lewis");
  });

  it("终端复用器（TMUX / STY / ZELLIJ）里忙碌时保持静态 ✳", () => {
    expect(isMultiplexedEnv({})).toBe(false);
    expect(isMultiplexedEnv({ TMUX: "/tmp/tmux-1/default,1,0" })).toBe(true);
    expect(isMultiplexedEnv({ STY: "1.pts" })).toBe(true);
    expect(isMultiplexedEnv({ ZELLIJ: "1" })).toBe(true);
    expect(
      composeTerminalTitle({ busy: true, frame: 1, multiplexed: true }),
    ).toBe("✳ lewis");
  });
});

describe("terminalTitle / 文本清洗", () => {
  it("剥掉 ANSI / 控制字符并把空白压成单行", () => {
    expect(flattenTitleText("  \x1b[31mred\x1b[0m\n  title\x07 ")).toBe(
      "red title",
    );
    expect(flattenTitleText("a\tb\rc")).toBe("a b c");
    // 嵌入的 OSC 序列（如终端超链接）整段剥掉
    expect(flattenTitleText("ok \x1b]8;;https://x\x07link")).toBe("ok link");
  });

  it("超长用户标题按码点截断并用 … 收尾", () => {
    expect(sanitizeTitleText("short", 10)).toBe("short");
    expect(sanitizeTitleText("1234567890", 10)).toBe("1234567890");
    expect(sanitizeTitleText("1234567890abcdef", 10)).toBe("123456789…");
    // 代理对按码点算，不劈开 emoji
    expect(Array.from(sanitizeTitleText("😀😀😀😀", 3)).join("")).toBe(
      "😀😀…",
    );
  });

  it("会话主题截断到 30 字符 + ...（与 webview 标签同口径）", () => {
    expect(topicTitleFromText(undefined)).toBeUndefined();
    expect(topicTitleFromText("   ")).toBeUndefined();
    expect(topicTitleFromText("短标题")).toBe("短标题");
    const long = "a".repeat(TOPIC_TITLE_MAX_CHARS);
    expect(topicTitleFromText(long)).toBe(long);
    expect(topicTitleFromText(`${long}b`)).toBe(`${long}...`);
  });

  it("首条真实用户消息作为主题，跳过 isMeta 隐藏消息", () => {
    const messages = [
      userMessage("hidden context", { isMeta: true }),
      userMessage("真实的第一条消息"),
      userMessage("第二条"),
    ];
    expect(firstUserTopicTitle(messages)).toBe("真实的第一条消息");
    expect(firstUserTopicTitle([])).toBeUndefined();
  });
});

describe("terminalTitle / OSC 序列", () => {
  it("普通终端用 OSC 0 + BEL（与 CC 的 SET_TITLE_AND_ICON 一致）", () => {
    expect(buildTitleOsc("✳ lewis", {})).toBe(`${ESC}]0;✳ lewis${BEL}`);
    expect(buildClearTitleOsc({})).toBe(`${ESC}]0;${BEL}`);
  });

  it("kitty 用 ST 结尾（ESC \\）", () => {
    expect(buildTitleOsc("x", { TERM: "xterm-kitty" })).toBe(
      `${ESC}]0;x${ST}`,
    );
    expect(buildTitleOsc("x", { KITTY_WINDOW_ID: "1" })).toBe(
      `${ESC}]0;x${ST}`,
    );
    expect(buildClearTitleOsc({ TERM: "xterm-kitty" })).toBe(
      `${ESC}]0;${ST}`,
    );
  });

  it("Windows 上只把 VT 终端认成支持 OSC", () => {
    expect(supportsWindowsOsc({})).toBe(false);
    expect(supportsWindowsOsc({ WT_SESSION: "abc" })).toBe(true);
    expect(supportsWindowsOsc({ TERM_PROGRAM: "vscode" })).toBe(true);
    expect(supportsWindowsOsc({ TERM_PROGRAM: "mintty" })).toBe(true);
    expect(supportsWindowsOsc({ TERM: "xterm-256color" })).toBe(true);
  });
});

describe("terminalTitle / 禁用开关", () => {
  it("LEWIS_DISABLE_TERMINAL_TITLE 只认真值词汇", () => {
    for (const value of ["1", "true", "TRUE", "yes", " on "]) {
      expect(
        isTerminalTitleDisabled({ [TERMINAL_TITLE_DISABLE_ENV]: value }),
      ).toBe(true);
    }
    for (const value of [undefined, "", "0", "false", "no", "off", "maybe"]) {
      const env =
        value === undefined ? {} : { [TERMINAL_TITLE_DISABLE_ENV]: value };
      expect(isTerminalTitleDisabled(env)).toBe(false);
    }
  });

  it("禁用时不写标题，退出也不清", () => {
    const stdout = fakeStdout();
    const writer = createTerminalTitleWriter({
      stdout,
      isTTY: true,
      argv: ["node", "lewis"],
      env: { [TERMINAL_TITLE_DISABLE_ENV]: "1" },
    });
    expect(writer.setTitle("✳ lewis")).toBe(false);
    expect(writer.clear()).toBe(false);
    expect(stdout.write).not.toHaveBeenCalled();
  });
});

describe("terminalTitle / 静默条件", () => {
  const base = {
    env: {} as Record<string, string | undefined>,
    platform: "linux" as const,
  };

  it("非 TTY 不写", () => {
    const stdout = fakeStdout();
    const writer = createTerminalTitleWriter({
      ...base,
      stdout,
      isTTY: false,
      argv: ["node", "lewis"],
    });
    expect(writer.setTitle("✳ lewis")).toBe(false);
    expect(writer.clear()).toBe(false);
    expect(stdout.write).not.toHaveBeenCalled();
  });

  it("print / daemon 形态不写", () => {
    for (const argv of [
      ["node", "lewis", "-p"],
      ["node", "lewis", "--print"],
      ["node", "lewis", "--print=json"],
      ["node", "lewis", "--daemon"],
      ["node", "lewis", "--daemon=socket"],
    ]) {
      const stdout = fakeStdout();
      const writer = createTerminalTitleWriter({
        ...base,
        stdout,
        isTTY: true,
        argv,
      });
      expect(writer.setTitle("✳ lewis")).toBe(false);
      expect(stdout.write).not.toHaveBeenCalled();
    }
  });

  it("stdout 写失败时不抛错，也不算写上去过", () => {
    const stdout = { write: vi.fn(() => { throw new Error("EPIPE"); }) };
    const writer = createTerminalTitleWriter({
      ...base,
      stdout,
      isTTY: true,
      argv: ["node", "lewis"],
    });
    expect(writer.setTitle("✳ lewis")).toBe(false);
    expect(writer.clear()).toBe(false);
  });
});

describe("terminalTitle / 生命周期", () => {
  const posix = {
    env: {} as Record<string, string | undefined>,
    platform: "linux" as const,
    isTTY: true,
    argv: ["node", "lewis"],
  };

  it("POSIX: 写 OSC、更新 OSC，clear 写空标题且幂等", () => {
    const stdout = fakeStdout();
    const writer = createTerminalTitleWriter({ ...posix, stdout });
    expect(writer.setTitle("✳ lewis")).toBe(true);
    expect(writer.setTitle("✳ 修复登录 bug")).toBe(true);
    expect(stdout.write.mock.calls).toEqual([
      [`${ESC}]0;✳ lewis${BEL}`],
      [`${ESC}]0;✳ 修复登录 bug${BEL}`],
    ]);
    expect(writer.clear()).toBe(true);
    expect(stdout.write).toHaveBeenLastCalledWith(
      `${ESC}]0;${BEL}`,
    );
    // 再清一次不重复写
    const calls = stdout.write.mock.calls.length;
    expect(writer.clear()).toBe(false);
    expect(stdout.write.mock.calls.length).toBe(calls);
  });

  it("没写过标题时 clear 是 no-op", () => {
    const stdout = fakeStdout();
    const writer = createTerminalTitleWriter({ ...posix, stdout });
    expect(writer.clear()).toBe(false);
    expect(stdout.write).not.toHaveBeenCalled();
  });

  it("win32 经典 conhost: 只写 process.title，不写 OSC", () => {
    const stdout = fakeStdout();
    const titles: string[] = [];
    const writer = createTerminalTitleWriter({
      stdout,
      isTTY: true,
      argv: ["node", "lewis"],
      platform: "win32",
      env: {},
      setProcessTitle: (title) => titles.push(title),
    });
    expect(writer.setTitle("✳ lewis")).toBe(true);
    expect(titles).toEqual(["✳ lewis"]);
    expect(stdout.write).not.toHaveBeenCalled();
    expect(writer.clear()).toBe(true);
    expect(titles).toEqual(["✳ lewis", ""]);
    expect(stdout.write).not.toHaveBeenCalled();
  });

  it("win32 VT 终端（Windows Terminal）: process.title 与 OSC 都写", () => {
    const stdout = fakeStdout();
    const titles: string[] = [];
    const writer = createTerminalTitleWriter({
      stdout,
      isTTY: true,
      argv: ["node", "lewis"],
      platform: "win32",
      env: { WT_SESSION: "abc" },
      setProcessTitle: (title) => titles.push(title),
    });
    expect(writer.setTitle("✳ lewis")).toBe(true);
    expect(titles).toEqual(["✳ lewis"]);
    expect(stdout.write).toHaveBeenCalledWith(`${ESC}]0;✳ lewis${BEL}`);
    expect(writer.clear()).toBe(true);
    expect(titles).toEqual(["✳ lewis", ""]);
    expect(stdout.write).toHaveBeenLastCalledWith(`${ESC}]0;${BEL}`);
  });

  it("退出兜底: 写过标题才用同步写清掉，清过之后不再重复", () => {
    const stdout = fakeStdout();
    let cleanup: (() => void) | undefined;
    const writeSync = vi.fn();
    const writer = createTerminalTitleWriter({
      ...posix,
      stdout,
      writeSync,
      registerExitCleanup: (handler) => {
        cleanup = handler;
      },
    });
    writer.setTitle("✳ lewis");
    expect(cleanup).toBeDefined();
    cleanup?.();
    expect(writeSync).toHaveBeenCalledWith(1, `${ESC}]0;${BEL}`);
    writeSync.mockClear();
    // clear 之后退出兜底无事可做
    writer.setTitle("✳ again");
    writer.clear();
    cleanup?.();
    expect(writeSync).not.toHaveBeenCalled();
  });

  it("退出兜底: win32 同时复位 process.title 与 OSC", () => {
    const stdout = fakeStdout();
    let cleanup: (() => void) | undefined;
    const writeSync = vi.fn();
    const titles: string[] = [];
    const writer = createTerminalTitleWriter({
      stdout,
      isTTY: true,
      argv: ["node", "lewis"],
      platform: "win32",
      env: { WT_SESSION: "abc" },
      setProcessTitle: (title) => titles.push(title),
      writeSync,
      registerExitCleanup: (handler) => {
        cleanup = handler;
      },
    });
    writer.setTitle("✳ lewis");
    cleanup?.();
    expect(titles).toEqual(["✳ lewis", ""]);
    expect(writeSync).toHaveBeenCalledWith(1, `${ESC}]0;${BEL}`);
  });

  it("退出兜底: 没写过标题时什么都不写", () => {
    const stdout = fakeStdout();
    let cleanup: (() => void) | undefined;
    const writeSync = vi.fn();
    const writer = createTerminalTitleWriter({
      ...posix,
      stdout,
      writeSync,
      registerExitCleanup: (handler) => {
        cleanup = handler;
      },
    });
    expect(cleanup).toBeUndefined();
    writer.clear();
    expect(writeSync).not.toHaveBeenCalled();
  });
});
