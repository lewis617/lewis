import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCliSettings } from "@core/utils/userSettings.js";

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
  it("忽略无法识别的 viewMode（含已退役的 verbose）与非布尔动效值", () => {
    for (const viewMode of ["verbose", "compact"]) {
      writeFileSync(
        file,
        JSON.stringify({ viewMode, prefersReducedMotion: "yes" }),
      );
      expect(readCliSettings(file)).toEqual({});
    }
  });
});