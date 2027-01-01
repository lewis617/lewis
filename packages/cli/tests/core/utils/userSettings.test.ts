import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contextLengthToContextWindow,
  contextWindowToContextLength,
  readCliSettings,
  readUserPreferenceSettings,
  readUserPreferenceView,
  updateUserPreferenceSettings,
} from "@core/utils/userSettings.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lewis-cli-settings-"));
  file = join(dir, "settings.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("readCliSettings", () => {
  it("缺失、空文件或损坏文件返回空对象", () => {
    expect(readCliSettings(file)).toEqual({});
    writeFileSync(file, "");
    expect(readCliSettings(file)).toEqual({});
    writeFileSync(file, "{not json");
    expect(readCliSettings(file)).toEqual({});
  });
  it("只读取 viewMode 与 prefersReducedMotion", () => {
    writeFileSync(
      file,
      JSON.stringify({
        viewMode: "focus",
        prefersReducedMotion: true,
        model: "other",
      }),
    );
    expect(readCliSettings(file)).toEqual({
      viewMode: "focus",
      prefersReducedMotion: true,
    });
  });
  it("接受显式 verbose（完整转录），忽略无法识别的 viewMode 与非布尔动效值", () => {
    writeFileSync(
      file,
      JSON.stringify({ viewMode: "verbose", prefersReducedMotion: "yes" }),
    );
    expect(readCliSettings(file)).toEqual({ viewMode: "verbose" });
    for (const raw of ["compact", "default"]) {
      writeFileSync(
        file,
        JSON.stringify({ viewMode: raw, prefersReducedMotion: "yes" }),
      );
      expect(readCliSettings(file)).toEqual({});
    }
  });
  it("读取 terminalTitleFromRename（只认布尔值）", () => {
    writeFileSync(file, JSON.stringify({ terminalTitleFromRename: false }));
    expect(readCliSettings(file)).toEqual({ terminalTitleFromRename: false });
    writeFileSync(file, JSON.stringify({ terminalTitleFromRename: "no" }));
    expect(readCliSettings(file)).toEqual({});
  });
  it("读取 preferredNotifChannel，认不出的取值当作没设置", () => {
    writeFileSync(
      file,
      JSON.stringify({ preferredNotifChannel: "iterm2_with_bell" }),
    );
    expect(readCliSettings(file)).toEqual({
      preferredNotifChannel: "iterm2_with_bell",
    });
    writeFileSync(file, JSON.stringify({ preferredNotifChannel: "nope" }));
    expect(readCliSettings(file)).toEqual({});
  });
});
describe("user preference settings", () => {
  it("updates only preference keys and preserves unrelated settings", async () => {
    writeFileSync(
      file,
      JSON.stringify({ model: "keep-me", env: { OTHER: "1" } }),
    );
    const updated = await updateUserPreferenceSettings(
      {
        language: "en-US",
        contextLength: 200,
        autoMemoryEnabled: false,
        autoMemoryFrequency: 5,
        enableReplCoreTools: true,
        viewMode: "focus",
        prefersReducedMotion: true,
        preferredNotifChannel: "notifications_disabled",
      },
      file,
    );
    expect(updated).toMatchObject({
      language: "en-US",
      contextLength: 200,
      autoMemoryEnabled: false,
      autoMemoryFrequency: 5,
      enableReplCoreTools: true,
      viewMode: "focus",
      prefersReducedMotion: true,
      preferredNotifChannel: "notifications_disabled",
    });
    const raw = JSON.parse(readFileSync(file, "utf8")) as {
      model: string;
      env: Record<string, string>;
      viewMode: string;
      preferredNotifChannel: string;
    };
    expect(raw.model).toBe("keep-me");
    expect(raw.env.OTHER).toBe("1");
    expect(raw.env.LEWIS_CONTEXT_WINDOW).toBe("200000");
    expect(raw.viewMode).toBe("focus");
    expect(raw.preferredNotifChannel).toBe("notifications_disabled");
    expect(contextLengthToContextWindow(128)).toBe(128000);
    expect(contextWindowToContextLength("128000")).toBe(128);
  });

  it("terminalTitleFromRename 只落在用户层并可写回", async () => {
    const updated = await updateUserPreferenceSettings(
      { terminalTitleFromRename: false },
      file,
    );
    expect(updated.terminalTitleFromRename).toBe(false);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    expect(raw.terminalTitleFromRename).toBe(false);
    const view = readUserPreferenceView(null, file, {});
    expect(view.values.terminalTitleFromRename).toBe(false);
    expect(view.sources.terminalTitleFromRename).toBe("user");
  });

  it("attributes user-file values and falls back to process env when unset", () => {
    writeFileSync(
      file,
      JSON.stringify({
        language: "zh-CN",
        env: { LEWIS_CONTEXT_WINDOW: "200000" },
        autoMemoryEnabled: true,
        autoMemoryFrequency: 7,
        viewMode: "focus",
        preferredNotifChannel: "iterm2",
      }),
    );
    expect(readUserPreferenceSettings(file)).toMatchObject({
      language: "zh-CN",
      contextLength: 200,
      viewMode: "focus",
      preferredNotifChannel: "iterm2",
    });
    const fromFile = readUserPreferenceView(null, file, {
      LEWIS_CONTEXT_WINDOW: "100000",
      LEWIS_DISABLE_AUTO_MEMORY: "1",
      LEWIS_AUTO_MEMORY_FREQUENCY: "10",
    });
    expect(fromFile.values).toMatchObject({
      contextLength: 200,
      autoMemoryEnabled: true,
      autoMemoryFrequency: 7,
      language: "zh-CN",
      viewMode: "focus",
      preferredNotifChannel: "iterm2",
    });
    expect(fromFile.sources).toMatchObject({
      contextLength: "user",
      autoMemoryEnabled: "user",
      autoMemoryFrequency: "user",
      language: "user",
      viewMode: "user",
      preferredNotifChannel: "user",
    });

    const emptyFile = join(dir, "empty-settings.json");
    writeFileSync(emptyFile, "{}");
    const fromEnv = readUserPreferenceView(null, emptyFile, {
      LEWIS_CONTEXT_WINDOW: "100000",
      LEWIS_DISABLE_AUTO_MEMORY: "1",
      LEWIS_AUTO_MEMORY_FREQUENCY: "10",
    });
    expect(fromEnv.values).toMatchObject({
      contextLength: 100,
      autoMemoryEnabled: false,
      autoMemoryFrequency: 10,
    });
    expect(fromEnv.sources).toMatchObject({
      contextLength: "env",
      autoMemoryEnabled: "env",
      autoMemoryFrequency: "env",
    });
  });

  describe("聚焦视图（顶层 viewMode）", () => {
    it("回读顶层键；只认 verbose / focus 两档，其余按未设置处理", () => {
      writeFileSync(file, JSON.stringify({ viewMode: "focus" }));
      expect(readUserPreferenceSettings(file).viewMode).toBe("focus");
      writeFileSync(file, JSON.stringify({ viewMode: "verbose" }));
      expect(readUserPreferenceSettings(file).viewMode).toBe("verbose");

      for (const raw of ["default", "brief", "FOCUS", true, 1, null]) {
        writeFileSync(file, JSON.stringify({ viewMode: raw }));
        expect(readUserPreferenceSettings(file).viewMode).toBe(undefined);
      }
    });

    it("旧写法 default 已退役：按未设置处理（不留兼容别名）", () => {
      writeFileSync(file, JSON.stringify({ viewMode: "default" }));
      expect(readUserPreferenceSettings(file).viewMode).toBe(undefined);
    });

    it("写回 verbose 是显式值（不删键：载荷没有删键语义）", async () => {
      writeFileSync(file, JSON.stringify({ viewMode: "focus" }));

      await updateUserPreferenceSettings({ viewMode: "verbose" }, file);

      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        viewMode: "verbose",
      });
    });

    it("非法档位（含退役的 default）算空载荷：不写盘，也不把文件改坏", async () => {
      writeFileSync(file, JSON.stringify({ viewMode: "focus" }));

      for (const raw of ["brief", "default"]) {
        await updateUserPreferenceSettings({ viewMode: raw as never }, file);
      }

      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        viewMode: "focus",
      });
    });
  });
});
