import React from "react";
import { render } from "../helpers/inkHarness.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  writeTerminalTitle: vi.fn(),
  clearTerminalTitle: vi.fn(),
  terminalTitleFromRename: undefined as boolean | undefined,
  chat: {
    customTitle: undefined as string | undefined,
    sessionTopic: undefined as string | undefined,
    isLoading: false,
    isCompacting: false,
    isConfirmationVisible: false,
    isBtwActive: false,
    prefersReducedMotion: false,
  },
}));

vi.mock("../../src/utils/terminalTitle.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/utils/terminalTitle.js")
  >("../../src/utils/terminalTitle.js");
  return {
    ...actual,
    writeTerminalTitle: mocks.writeTerminalTitle,
    clearTerminalTitle: mocks.clearTerminalTitle,
  };
});

vi.mock("../../src/core/index.js", () => ({
  readCliSettings: () => ({
    terminalTitleFromRename: mocks.terminalTitleFromRename,
  }),
}));

vi.mock("../../src/contexts/useChat.js", () => ({
  useChat: () => mocks.chat,
}));

import { TerminalTitle } from "../../src/components/TerminalTitle.js";
import { TITLE_ANIMATION_INTERVAL_MS } from "../../src/utils/terminalTitle.js";

describe("TerminalTitle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    mocks.terminalTitleFromRename = undefined;
    Object.assign(mocks.chat, {
      customTitle: undefined,
      sessionTopic: undefined,
      isLoading: false,
      isCompacting: false,
      isConfirmationVisible: false,
      isBtwActive: false,
      prefersReducedMotion: false,
    });
  });

  it("挂载时写产品名标题并带静态前缀 ✳", async () => {
    render(<TerminalTitle />);
    await vi.waitFor(() => {
      expect(mocks.writeTerminalTitle).toHaveBeenCalledWith("✳ lewis");
    });
  });

  it("会话主题与 /rename 标题按优先级进入标题", async () => {
    mocks.chat.sessionTopic = "修复登录 bug";
    const { rerender } = render(<TerminalTitle />);
    await vi.waitFor(() => {
      expect(mocks.writeTerminalTitle).toHaveBeenLastCalledWith(
        "✳ 修复登录 bug",
      );
    });

    mocks.chat.customTitle = "登录修复";
    rerender(<TerminalTitle />);
    await vi.waitFor(() => {
      expect(mocks.writeTerminalTitle).toHaveBeenLastCalledWith("✳ 登录修复");
    });
  });

  it("terminalTitleFromRename=false 时忽略 /rename 标题", async () => {
    mocks.terminalTitleFromRename = false;
    mocks.chat.customTitle = "登录修复";
    mocks.chat.sessionTopic = "修复登录 bug";
    render(<TerminalTitle />);
    await vi.waitFor(() => {
      expect(mocks.writeTerminalTitle).toHaveBeenLastCalledWith(
        "✳ 修复登录 bug",
      );
    });
  });

  it("忙碌时前缀换成动画帧 ◐，每 960ms 换一帧", async () => {
    vi.useFakeTimers();
    mocks.chat.isLoading = true;
    render(<TerminalTitle />);
    await vi.waitFor(() => {
      expect(mocks.writeTerminalTitle).toHaveBeenLastCalledWith("◐ lewis");
    });

    await vi.advanceTimersByTimeAsync(TITLE_ANIMATION_INTERVAL_MS);
    await vi.waitFor(() => {
      expect(mocks.writeTerminalTitle).toHaveBeenLastCalledWith("◑ lewis");
    });
  });

  it("在 tmux 等复用器里忙碌时仍用静态 ✳", async () => {
    const original = process.env.TMUX;
    process.env.TMUX = "/tmp/tmux-1/default,1,0";
    try {
      mocks.chat.isLoading = true;
      render(<TerminalTitle />);
      await vi.waitFor(() => {
        expect(mocks.writeTerminalTitle).toHaveBeenLastCalledWith("✳ lewis");
      });
    } finally {
      if (original === undefined) delete process.env.TMUX;
      else process.env.TMUX = original;
    }
  });

  it("等待确认、/btw 浮层与减少动效时动画停下，回到静态 ✳", async () => {
    for (const override of [
      { isConfirmationVisible: true },
      { isBtwActive: true },
      { prefersReducedMotion: true },
    ]) {
      mocks.writeTerminalTitle.mockClear();
      Object.assign(mocks.chat, {
        isLoading: true,
        isConfirmationVisible: false,
        isBtwActive: false,
        prefersReducedMotion: false,
        ...override,
      });
      const { unmount } = render(<TerminalTitle />);
      await vi.waitFor(() => {
        expect(mocks.writeTerminalTitle).toHaveBeenLastCalledWith("✳ lewis");
      });
      unmount();
    }
  });

  it("卸载时清掉终端标题", async () => {
    const { unmount } = render(<TerminalTitle />);
    await vi.waitFor(() => {
      expect(mocks.writeTerminalTitle).toHaveBeenCalled();
    });
    unmount();
    expect(mocks.clearTerminalTitle).toHaveBeenCalled();
  });
});
