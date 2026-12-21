import { describe, it, expect, vi } from "vitest";
import {
  IDLE_TURN_COMPLETED_BODY,
  IDLE_TURN_ERROR_BODY,
  NOTIF_TITLE,
  buildNotifPayload,
  confirmationDetail,
  describeConfirmationRequest,
  detectNotifTransport,
  notifyTerminal,
  resolveNotifTransports,
  sanitizeNotifText,
  terminalNotifySuppressed,
} from "../../src/utils/terminalNotify.js";
import {
  DEFAULT_PREFERRED_NOTIF_CHANNEL,
  PREFERRED_NOTIF_CHANNELS,
  asPreferredNotifChannel,
} from "../../src/core/constants/notifChannel.js";

const OSC = "\x1b]";
const BEL = "\x07";

function fakeStdout() {
  return { write: vi.fn() };
}

describe("terminalNotify / 终端探测", () => {
  it("iTerm2 与 WezTerm 走 OSC 9", () => {
    expect(detectNotifTransport({ TERM_PROGRAM: "iTerm.app" })).toBe("osc9");
    expect(detectNotifTransport({ TERM_PROGRAM: "WezTerm" })).toBe("osc9");
  });

  it("Windows Terminal / Konsole / VTE 走 OSC 777", () => {
    expect(detectNotifTransport({ WT_SESSION: "abc" })).toBe("osc777");
    expect(detectNotifTransport({ KONSOLE_VERSION: "240000" })).toBe("osc777");
    expect(detectNotifTransport({ VTE_VERSION: "7600" })).toBe("osc777");
  });

  it("认不出的终端回退 BEL", () => {
    expect(detectNotifTransport({})).toBe("bell");
    expect(detectNotifTransport({ TERM_PROGRAM: "Apple_Terminal" })).toBe(
      "bell",
    );
    expect(detectNotifTransport({ TERM: "xterm-256color" })).toBe("bell");
  });

  it("空的 TERM_PROGRAM 当作没设置", () => {
    expect(detectNotifTransport({ TERM_PROGRAM: "  " })).toBe("bell");
  });
});

describe("terminalNotify / 通道档位", () => {
  it("auto 走环境探测", () => {
    expect(
      resolveNotifTransports("auto", { TERM_PROGRAM: "iTerm.app" }),
    ).toEqual(["osc9"]);
    expect(resolveNotifTransports("auto", {})).toEqual(["bell"]);
  });

  it("显式档位不看环境", () => {
    expect(resolveNotifTransports("iterm2", {})).toEqual(["osc9"]);
    expect(
      resolveNotifTransports("iterm2_with_bell", { WT_SESSION: "x" }),
    ).toEqual(["osc9", "bell"]);
    expect(
      resolveNotifTransports("terminal_bell", { TERM_PROGRAM: "iTerm.app" }),
    ).toEqual(["bell"]);
  });

  it("notifications_disabled 一条都不发", () => {
    expect(
      resolveNotifTransports("notifications_disabled", {
        TERM_PROGRAM: "iTerm.app",
      }),
    ).toEqual([]);
  });
});

describe("terminalNotify / 序列", () => {
  it("OSC 9 拼成 标题: 正文", () => {
    expect(
      buildNotifPayload("osc9", NOTIF_TITLE, IDLE_TURN_COMPLETED_BODY),
    ).toBe(OSC + "9;lewis: 本轮已完成" + BEL);
  });

  it("OSC 777 拼成 notify;标题;正文", () => {
    expect(
      buildNotifPayload("osc777", NOTIF_TITLE, IDLE_TURN_COMPLETED_BODY),
    ).toBe(OSC + "777;notify;lewis;本轮已完成" + BEL);
  });

  it("BEL 就是一声铃", () => {
    expect(
      buildNotifPayload("bell", NOTIF_TITLE, IDLE_TURN_COMPLETED_BODY),
    ).toBe(BEL);
  });
});

describe("sanitizeNotifText", () => {
  it("控制字符换成空格、空白折叠", () => {
    expect(sanitizeNotifText("跑 \x07 完了\n\t next")).toBe("跑 完了 next");
  });

  it("ESC 与 C1 也洗掉", () => {
    expect(sanitizeNotifText("a\x1b[31mb\x9b")).toBe("a [31mb");
  });

  it("超长按码点截断并加省略号", () => {
    expect(sanitizeNotifText("字".repeat(300), 10)).toBe("字".repeat(9) + "…");
  });

  it("全空白清洗后是空串", () => {
    expect(sanitizeNotifText(" \n\t ")).toBe("");
  });
});

describe("notifyTerminal / 守卫", () => {
  it("stdout 不是 TTY 不发", () => {
    const stdout = fakeStdout();
    expect(
      notifyTerminal("本轮已完成", {
        stdout,
        isTTY: false,
        argv: [],
        env: { TERM_PROGRAM: "iTerm.app" },
      }),
    ).toBe(false);
    expect(stdout.write).not.toHaveBeenCalled();
  });

  it("print 模式与 daemon 不发", () => {
    const argvs = [
      ["node", "lewis", "-p", "hi"],
      ["node", "lewis", "--print"],
      ["node", "lewis", "--print=json"],
      ["node", "lewis", "--daemon"],
      ["node", "lewis", "--daemon=1"],
    ];
    for (const argv of argvs) {
      const stdout = fakeStdout();
      expect(
        notifyTerminal("本轮已完成", { stdout, isTTY: true, argv, env: {} }),
      ).toBe(false);
      expect(stdout.write).not.toHaveBeenCalled();
    }
  });

  it("交互 TUI 的 argv 不拦", () => {
    expect(
      terminalNotifySuppressed({ isTTY: true, argv: ["node", "lewis", "hi"] }),
    ).toBe(false);
  });

  it("notifications_disabled 不发", () => {
    const stdout = fakeStdout();
    expect(
      notifyTerminal("本轮已完成", {
        stdout,
        isTTY: true,
        argv: [],
        env: { TERM_PROGRAM: "iTerm.app" },
        preference: "notifications_disabled",
      }),
    ).toBe(false);
    expect(stdout.write).not.toHaveBeenCalled();
  });

  it("清洗完是空正文时不发", () => {
    const stdout = fakeStdout();
    expect(
      notifyTerminal(" \x07 ", { stdout, isTTY: true, argv: [], env: {} }),
    ).toBe(false);
    expect(stdout.write).not.toHaveBeenCalled();
  });

  it("stdout 写失败不影响主流程", () => {
    const stdout = {
      write: vi.fn(() => {
        throw new Error("stdout closed");
      }),
    };
    expect(
      notifyTerminal("本轮已完成", { stdout, isTTY: true, argv: [], env: {} }),
    ).toBe(false);
  });
});

describe("notifyTerminal / 真发", () => {
  it("auto + iTerm2 只写一次 OSC 9", () => {
    const stdout = fakeStdout();
    expect(
      notifyTerminal(IDLE_TURN_COMPLETED_BODY, {
        stdout,
        isTTY: true,
        argv: [],
        env: { TERM_PROGRAM: "iTerm.app" },
      }),
    ).toBe(true);
    expect(stdout.write).toHaveBeenCalledTimes(1);
    expect(stdout.write).toHaveBeenCalledWith(
      OSC + "9;lewis: 本轮已完成" + BEL,
    );
  });

  it("iterm2_with_bell 把两条序列合成一次写入", () => {
    const stdout = fakeStdout();
    notifyTerminal(IDLE_TURN_ERROR_BODY, {
      stdout,
      isTTY: true,
      argv: [],
      env: {},
      preference: "iterm2_with_bell",
    });
    expect(stdout.write).toHaveBeenCalledTimes(1);
    expect(stdout.write).toHaveBeenCalledWith(
      OSC + "9;lewis: " + IDLE_TURN_ERROR_BODY + BEL + BEL,
    );
  });

  it("WT_SESSION 走 OSC 777", () => {
    const stdout = fakeStdout();
    notifyTerminal("命令执行待确认：npm test", {
      stdout,
      isTTY: true,
      argv: [],
      env: { WT_SESSION: "x" },
    });
    expect(stdout.write).toHaveBeenCalledWith(
      OSC + "777;notify;lewis;命令执行待确认：npm test" + BEL,
    );
  });

  it("正文里的 BEL 被洗掉，序列不会被截断", () => {
    const stdout = fakeStdout();
    notifyTerminal("rm \x07 -rf", {
      stdout,
      isTTY: true,
      argv: [],
      env: { TERM_PROGRAM: "iTerm.app" },
    });
    expect(stdout.write).toHaveBeenCalledWith(OSC + "9;lewis: rm -rf" + BEL);
  });
});

describe("notifChannel 取值", () => {
  it("白名单是 Claude Code 那五个，缺省 auto", () => {
    expect(PREFERRED_NOTIF_CHANNELS).toEqual([
      "auto",
      "iterm2",
      "iterm2_with_bell",
      "terminal_bell",
      "notifications_disabled",
    ]);
    expect(DEFAULT_PREFERRED_NOTIF_CHANNEL).toBe("auto");
  });

  it("认不出的值当作没设置", () => {
    expect(asPreferredNotifChannel("iterm2")).toBe("iterm2");
    expect(asPreferredNotifChannel("default")).toBeUndefined();
    expect(asPreferredNotifChannel(undefined)).toBeUndefined();
    expect(asPreferredNotifChannel(null)).toBeUndefined();
    expect(asPreferredNotifChannel(3)).toBeUndefined();
  });
});

describe("describeConfirmationRequest", () => {
  it("AskUserQuestion 算提问，取第一个问题", () => {
    expect(
      describeConfirmationRequest("AskUserQuestion", {
        questions: [{ question: "要不要继续？" }],
      }),
    ).toEqual({ kind: "question", body: "问题待回答：要不要继续？" });
  });

  it("没有问题时只留类别", () => {
    expect(describeConfirmationRequest("AskUserQuestion", {})).toEqual({
      kind: "question",
      body: "问题待回答",
    });
  });

  it("shell 取命令行首行", () => {
    expect(
      describeConfirmationRequest("Bash", {
        command: "npm test\nnpm run build",
      }),
    ).toEqual({ kind: "permission", body: "命令执行待确认：npm test" });
  });

  it("PowerShell 也算 shell", () => {
    expect(
      describeConfirmationRequest("PowerShell", { command: "dir" }),
    ).toEqual({ kind: "permission", body: "命令执行待确认：dir" });
  });

  it("Edit / Write 取文件路径", () => {
    expect(
      describeConfirmationRequest("Edit", { file_path: "/tmp/a.ts" }),
    ).toEqual({ kind: "permission", body: "代码修改待确认：/tmp/a.ts" });
    expect(
      describeConfirmationRequest("Write", { file_path: "/tmp/b.ts" }),
    ).toEqual({ kind: "permission", body: "代码修改待确认：/tmp/b.ts" });
  });

  it("计划确认", () => {
    expect(describeConfirmationRequest("ExitPlanMode", {})).toEqual({
      kind: "permission",
      body: "计划待确认",
    });
    expect(describeConfirmationRequest("EnterPlanMode", {})).toEqual({
      kind: "permission",
      body: "计划待确认",
    });
  });

  it("其它工具回退到泛称", () => {
    expect(describeConfirmationRequest("SomeTool", {})).toEqual({
      kind: "permission",
      body: "操作待确认",
    });
  });
});

describe("confirmationDetail", () => {
  it("明细压成一行并截断到 120 码点", () => {
    expect(confirmationDetail("Bash", { command: "a".repeat(200) })).toBe(
      "a".repeat(119) + "…",
    );
  });

  it("没有明细时是空串", () => {
    expect(confirmationDetail("SomeTool", {})).toBe("");
  });
});
