import { describe, expect, it } from "vitest";
import {
  WSL_BRIDGE_SCRIPT,
  buildWslBridgeSpec,
  buildWslRawSpec,
  decodeWslOutput,
  isWslHost,
  isWslSupportedPlatform,
  listWslDistros,
  parseWslDistroList,
  parseWslHostId,
  wslHostId,
  wslUncPath,
} from "../src/main/wslHosts";

describe("wslHosts", () => {
  it("encodes and decodes host ids", () => {
    expect(wslHostId("Ubuntu-24.04")).toBe("wsl:Ubuntu-24.04");
    expect(parseWslHostId("wsl:Ubuntu-24.04")).toBe("Ubuntu-24.04");
    expect(parseWslHostId("wsl:")).toBeNull();
    expect(parseWslHostId("local")).toBeNull();
    expect(parseWslHostId("ssh-1")).toBeNull();
    expect(isWslHost("wsl:Debian")).toBe(true);
    expect(isWslHost("Debian")).toBe(false);
  });

  it("decodes UTF-16LE (BOM or NUL high bytes) and UTF-8 output", () => {
    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("Ubuntu  Running  2", "utf16le"),
    ]);
    expect(decodeWslOutput(utf16)).toBe("Ubuntu  Running  2");
    const utf16NoBom = Buffer.from("Debian  Stopped  2", "utf16le");
    expect(decodeWslOutput(utf16NoBom)).toBe("Debian  Stopped  2");
    expect(decodeWslOutput(Buffer.from("Ubuntu  Running  2", "utf8"))).toBe(
      "Ubuntu  Running  2",
    );
    expect(decodeWslOutput(Buffer.from("\uFEFFUbuntu", "utf8"))).toBe("Ubuntu");
  });

  it("parses wsl --list --verbose output", () => {
    const text = [
      "  NAME            STATE           VERSION",
      "* Ubuntu-24.04    Running         2",
      "  Debian          Stopped         2",
      "  Legacy One      Running         1",
      "  ubuntu-24.04    Stopped         2",
      "",
    ].join("\r\n");
    expect(parseWslDistroList(text)).toEqual([
      { name: "Ubuntu-24.04", version: 2, isDefault: true, running: true },
      { name: "Debian", version: 2, isDefault: false, running: false },
      { name: "Legacy One", version: 1, isDefault: false, running: true },
    ]);
  });

  it("ignores malformed lines and empty input", () => {
    expect(parseWslDistroList("")).toEqual([]);
    expect(parseWslDistroList("garbage line\n  \n")).toEqual([]);
  });

  it("builds exec specs with login shell and raw sh", () => {
    const raw = buildWslRawSpec("Ubuntu", "printf hi");
    expect(raw.args.slice(0, 4)).toEqual(["-d", "Ubuntu", "-e", "sh"]);
    expect(raw.args[4]).toBe("-c");
    expect(raw.args[5]).toBe("printf hi");
    const bridge = buildWslBridgeSpec("Ubuntu", "/home/u/.lewis/d.sock");
    expect(bridge.args.slice(0, 4)).toEqual(["-d", "Ubuntu", "-e", "node"]);
    expect(bridge.args[4]).toBe("-e");
    expect(bridge.args[5]).toBe(WSL_BRIDGE_SCRIPT);
    expect(bridge.args[6]).toBe("/home/u/.lewis/d.sock");
    const managedBridge = buildWslBridgeSpec(
      "Ubuntu",
      "/home/u/.lewis/d.sock",
      "/home/u/.lewis/runtime/node/bin/node",
    );
    expect(managedBridge.args.slice(0, 4)).toEqual([
      "-d",
      "Ubuntu",
      "-e",
      "/home/u/.lewis/runtime/node/bin/node",
    ]);
    expect(managedBridge.args[5]).toBe(WSL_BRIDGE_SCRIPT);
    expect(managedBridge.args[6]).toBe("/home/u/.lewis/d.sock");
    expect(WSL_BRIDGE_SCRIPT).toContain("require('net')");
  });

  it("maps absolute distro paths to a UNC path", () => {
    expect(wslUncPath("Ubuntu", "/home/u/proj")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj",
    );
    expect(wslUncPath("Ubuntu", "/")).toBe("\\\\wsl.localhost\\Ubuntu\\");
    expect(wslUncPath("Ubuntu", "relative/path")).toBeNull();
    expect(wslUncPath("Ubuntu", "/home/../etc")).toBeNull();
    expect(wslUncPath("Ubuntu", "/home\\u")).toBeNull();
    expect(wslUncPath("Ubuntu", "/home/\0x")).toBeNull();
  });

  it("is unsupported outside Windows and lists nothing there", async () => {
    if (process.platform !== "win32") {
      expect(isWslSupportedPlatform()).toBe(false);
      expect(await listWslDistros()).toEqual([]);
    }
  });
});
