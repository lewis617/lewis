import { describe, expect, it, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  LOCAL_HOST,
  buildSshSpawnArgs,
  buildSshTunnelArgs,
  getSshConnections,
  hostDisplayLabel,
  parseSshConfigHosts,
  readSshConfigHosts,
  resetRemoteShellCache,
  setSshConnections,
  shellQuote,
  validateSshConnectionInput,
} from "../src/main/sshHosts";

describe("sshHosts", () => {
  beforeEach(() => {
    setSshConnections([]);
    resetRemoteShellCache();
  });

  it("validates and normalizes connection input", () => {
    const ok = validateSshConnectionInput(
      { name: "", host: " dev@box ", port: "2222", identityFile: " ~/.ssh/id_ed25519 " },
      [],
    );
    expect(ok).toEqual({
      ok: true,
      value: {
        id: undefined,
        name: "dev@box",
        host: "dev@box",
        port: 2222,
        identityFile: "~/.ssh/id_ed25519",
      },
    });
  });

  it("rejects malformed hosts and ports", () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ host: "" }, "Host is required"],
      [{ host: "ssh://box" }, "ssh:// prefix"],
      [{ host: "a b" }, "cannot contain spaces"],
      [{ host: "-box" }, "cannot start with -"],
      [{ host: "dev@box:2222" }, "Put the port in the port field"],
      [{ host: "box;rm" }, "Host may only contain"],
      [{ host: "box", port: "0" }, "Port must be a number between 1 and 65535"],
      [{ host: "box", port: "70000" }, "Port must be a number"],
      [{ host: "box", port: "abc" }, "Port must be a number"],
    ];
    for (const [input, expected] of cases) {
      const result = validateSshConnectionInput(input, []);
      expect(result.ok, JSON.stringify(input)).toBe(false);
      if (!result.ok) expect(result.error).toContain(expected);
    }
  });

  it("allows the ssh_config alias, IPv6 literal and underscore shapes", () => {
    for (const host of ["my-alias", "fe80::1", "[::1]", "user@host_name", "a.b~1"]) {
      expect(validateSshConnectionInput({ host }, []).ok, host).toBe(true);
    }
  });

  it("rejects duplicate hosts unless editing that same entry", () => {
    const existing = [
      { id: "ssh-1", name: "Box", host: "dev@box" },
      { id: "ssh-2", name: "Other", host: "other" },
    ];
    const dup = validateSshConnectionInput({ host: "dev@box" }, existing);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toContain("A connection already uses this host: Box");
    expect(
      validateSshConnectionInput({ id: "ssh-1", host: "dev@box" }, existing).ok,
    ).toBe(true);
  });

  it("quotes shell arguments with single-quote escaping", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("a b")).toBe("'a b'");
  });

  it("builds ssh spawn args with entry port/key", () => {
    setSshConnections([
      { id: "ssh-1", name: "Box", host: "dev@box", port: 2222, identityFile: "/k/id" },
    ]);
    const args = buildSshSpawnArgs("ssh-1", "echo hi");
    expect(args).toEqual([
      "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", "ConnectTimeout=15",
      "-p", "2222",
      "-i", "/k/id",
      "dev@box",
      "echo hi",
    ]);
    // Unknown ids degrade to the id itself.
    expect(buildSshSpawnArgs("ghost", "x").slice(-2)).toEqual(["ghost", "x"]);
  });

  it("builds tunnel args with forwarding and keepalive options", () => {
    setSshConnections([{ id: "ssh-1", name: "Box", host: "dev@box" }]);
    const args = buildSshTunnelArgs("ssh-1", "/tmp/l.sock", "/home/u/.lewis/d.sock");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("ServerAliveInterval=15");
    expect(args).toContain("ServerAliveCountMax=4");
    const n = args.indexOf("-N");
    expect(args.slice(n, n + 3)).toEqual(["-N", "-L", "/tmp/l.sock:/home/u/.lewis/d.sock"]);
    expect(args[args.length - 1]).toBe("dev@box");
  });

  it("labels hosts by kind and connection state", () => {
    setSshConnections([{ id: "ssh-1", name: "Box", host: "dev@box" }]);
    expect(hostDisplayLabel(LOCAL_HOST)).toBe("Local");
    expect(hostDisplayLabel("wsl:Ubuntu")).toBe("Ubuntu (WSL)");
    expect(hostDisplayLabel("ssh-1")).toBe("Box");
    expect(hostDisplayLabel("gone")).toBe("gone (connection deleted)");
    expect(getSshConnections()).toHaveLength(1);
  });

  it("parses concrete Host aliases from ssh config text", () => {
    const config = [
      "# comment",
      "Host *",
      "  User nobody",
      "Host dev-box",
      "Host !skip box2 *.wild a?b",
      "Host local wsl:Ubuntu has:colon",
      "Host dev-box DEV-BOX",
      "host third",
    ].join("\n");
    expect(parseSshConfigHosts(config)).toEqual(["dev-box", "box2", "third"]);
  });

  it("reads an ssh config file and returns [] when missing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-ssh-cfg-"));
    const file = path.join(dir, "config");
    fs.writeFileSync(file, "Host alpha\nHost beta gamma\n");
    expect(readSshConfigHosts(file)).toEqual(["alpha", "beta", "gamma"]);
    expect(readSshConfigHosts(path.join(dir, "nope"))).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
