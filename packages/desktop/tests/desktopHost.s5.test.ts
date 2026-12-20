import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DesktopHost } from "../src/main/desktopHost";
import { ConfigStore } from "../src/main/configStore";
import { LOCAL_HOST, setSshConnections } from "../src/main/sshHosts";
import { RemoteHostUnreachableError } from "../src/main/remoteHosts";

describe("DesktopHost S5 remote hosts", () => {
  let tempDir: string;
  let hosts: DesktopHost[] = [];
  let post: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-desktop-s5-"));
    hosts = [];
    setSshConnections([]);
  });

  afterEach(async () => {
    for (const host of hosts) await host.dispose();
    setSshConnections([]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function makeHost(): DesktopHost {
    const store = new ConfigStore(path.join(tempDir, "lewis-desktop.json"));
    // Mark the ssh_config migration done with an empty library so the test
    // does not read the developer machine's ~/.ssh/config.
    store.setSshConnections([], true);
    const host = new DesktopHost(store);
    post = vi.fn();
    (host as unknown as { postMessage: (m: unknown) => void }).postMessage =
      post as unknown as (m: unknown) => void;
    // Never spawn a real ssh connection in unit tests.
    (
      host as unknown as { ensureClientFor: (h: string) => Promise<void> }
    ).ensureClientFor = vi.fn(async () => {
      throw new Error("ssh unavailable in test");
    });
    hosts.push(host);
    return host;
  }

  function messagesFor(command: string): Array<Record<string, unknown>> {
    return post.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((message) => message.command === command);
  }

  function lastMessage(command: string): Record<string, unknown> | undefined {
    const all = messagesFor(command);
    return all[all.length - 1];
  }

  it("lists WSL distros (WSL 1 disabled) and saved SSH connections", async () => {
    const host = makeHost();
    host.wslDistros = [
      { name: "Ubuntu", version: 2, isDefault: true, running: true },
      { name: "Legacy", version: 1, isDefault: false, running: false },
    ];
    host.configStore.setSshConnections([
      { id: "ssh-1", name: "Box", host: "dev@box" },
    ]);
    // handleSaveSshConnection installs the library into sshHosts; reuse it for
    // a second entry to assert ordering.
    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      requestId: "save-1",
      input: { name: "Second", host: "dev@second" },
    });
    const options = host.hostOptions();
    expect(options.slice(0, 3)).toEqual([
      { id: LOCAL_HOST, label: "Local", kind: "local" },
      { id: "wsl:Ubuntu", label: "Ubuntu", kind: "wsl" },
      {
        id: "wsl:Legacy",
        label: "Legacy",
        kind: "wsl",
        disabled: true,
        hint: "WSL 1: not supported",
      },
    ]);
    expect(options.filter((o) => o.kind === "ssh")).toEqual([
      { id: "ssh-1", label: "Box", kind: "ssh" },
      { id: expect.stringMatching(/^ssh-/), label: "Second", kind: "ssh" },
    ]);
  });

  it("saves a new connection, persists it, selects it and pushes state", async () => {
    const host = makeHost();
    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      requestId: "r1",
      input: { name: " Box ", host: " dev@box ", port: "2222" },
    });
    const result = lastMessage("desktopSshConnectionResult");
    expect(result).toMatchObject({ requestId: "r1", ok: true });
    const id = result?.id as string;
    expect(id).toMatch(/^ssh-/);
    const stored = host.configStore.getSshConnections();
    expect(stored).toEqual([
      { id, name: "Box", host: "dev@box", port: 2222 },
    ]);
    expect(lastMessage("desktopWorkdirState")).toMatchObject({
      hosts: [id],
      sshConnections: [{ id, name: "Box", host: "dev@box", port: 2222 }],
    });
    // Selecting the new host tried to connect (ensureClientFor stubbed to
    // fail) and surfaced an actionable toast instead of throwing.
    const toast = messagesFor("showToast").pop() as {
      toast?: { type?: string; message?: string };
    };
    expect(toast?.toast?.type).toBe("error");
    expect(toast?.toast?.message).toContain("Failed to connect to Box:");
  });

  it("rejects invalid saves without touching the library", async () => {
    const host = makeHost();
    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      requestId: "r2",
      input: { host: "" },
    });
    expect(lastMessage("desktopSshConnectionResult")).toMatchObject({
      requestId: "r2",
      ok: false,
      error: expect.stringContaining("Host is required"),
    });
    expect(host.configStore.getSshConnections()).toEqual([]);
  });

  it("edits an existing connection without reconnecting", async () => {
    const host = makeHost();
    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      requestId: "r3",
      input: { name: "Box", host: "dev@box" },
    });
    const id = lastMessage("desktopSshConnectionResult")?.id as string;
    const ensure = (
      host as unknown as { ensureClientFor: ReturnType<typeof vi.fn> }
    ).ensureClientFor;
    ensure.mockClear();
    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      requestId: "r4",
      input: { id, name: "Renamed", host: "dev@box", port: "2200" },
    });
    expect(lastMessage("desktopSshConnectionResult")).toMatchObject({
      requestId: "r4",
      ok: true,
      id,
    });
    expect(host.configStore.getSshConnections()).toEqual([
      { id, name: "Renamed", host: "dev@box", port: 2200 },
    ]);
    expect(ensure).not.toHaveBeenCalled();
    expect(lastMessage("desktopWorkdirState")).toMatchObject({
      sshConnections: [{ id, name: "Renamed", host: "dev@box", port: 2200 }],
    });
  });

  it("deletes a connection and releases a live client/tunnel", async () => {
    const host = makeHost();
    await host.handleWebviewMessage({
      command: "desktopSaveSshConnection",
      requestId: "r5",
      input: { name: "Box", host: "dev@box" },
    });
    const id = lastMessage("desktopSshConnectionResult")?.id as string;
    const dispose = vi.fn();
    const close = vi.fn();
    host.remoteHosts.set(id, {
      client: { dispose } as never,
      router: null,
      close,
      initPromise: Promise.resolve(),
    });
    await host.handleWebviewMessage({
      command: "desktopDeleteSshConnection",
      requestId: "r6",
      id,
    });
    expect(lastMessage("desktopSshConnectionResult")).toMatchObject({
      requestId: "r6",
      ok: true,
      id,
    });
    expect(host.configStore.getSshConnections()).toEqual([]);
    expect(dispose).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    expect(host.remoteHosts.has(id)).toBe(false);
    expect(lastMessage("desktopWorkdirState")).toMatchObject({
      hosts: [],
      sshConnections: [],
    });
    const toast = messagesFor("showToast").pop() as {
      toast?: { type?: string; message?: string };
    };
    expect(toast?.toast).toMatchObject({ type: "success", message: "Host deleted: Box" });
  });

  it("rejects deleting an unknown connection", async () => {
    const host = makeHost();
    await host.handleWebviewMessage({
      command: "desktopDeleteSshConnection",
      requestId: "r7",
      id: "missing",
    });
    expect(lastMessage("desktopSshConnectionResult")).toMatchObject({
      requestId: "r7",
      ok: false,
      error: "Connection not found",
    });
  });

  it("validates host selection for unknown ids and unavailable WSL distros", async () => {
    const host = makeHost();
    await host.handleSelectHost("not-a-host");
    let toast = messagesFor("showToast").pop() as {
      toast?: { type?: string; message?: string };
    };
    expect(toast?.toast?.message).toBe("Unknown host: not-a-host");
    await host.handleSelectHost("wsl:Ghost");
    toast = messagesFor("showToast").pop() as {
      toast?: { type?: string; message?: string };
    };
    expect(toast?.toast?.message).toBe("WSL distro 'Ghost' is not available");
  });

  it("distinguishes missing remote directories from transport failures", async () => {
    const host = makeHost();
    const ensure = (
      host as unknown as { ensureClientFor: ReturnType<typeof vi.fn> }
    ).ensureClientFor;
    const request = vi.fn();
    (
      host as unknown as { utilityClientFor: (h: string) => unknown }
    ).utilityClientFor = () => ({ request });

    ensure.mockResolvedValueOnce(undefined);
    request.mockResolvedValueOnce({});
    await expect(host.pathExistsOn("ssh-1", "/repo")).resolves.toBe(true);

    ensure.mockResolvedValueOnce(undefined);
    request.mockRejectedValueOnce(new Error("目录不存在或不可读: /gone"));
    await expect(host.pathExistsOn("ssh-1", "/gone")).resolves.toBe(false);

    ensure.mockResolvedValueOnce(undefined);
    request.mockRejectedValueOnce(new Error("ECONNRESET"));
    await expect(host.pathExistsOn("ssh-1", "/repo")).rejects.toBeInstanceOf(
      RemoteHostUnreachableError,
    );

    ensure.mockRejectedValueOnce(new Error("ssh: connect timed out"));
    await expect(host.pathExistsOn("ssh-1", "/repo")).rejects.toThrow(
      "Cannot reach host ssh-1: ssh: connect timed out",
    );
  });

  it("lists remote directories over the host daemon RPC and replies by requestId", async () => {
    const host = makeHost();
    const ensure = (
      host as unknown as { ensureClientFor: ReturnType<typeof vi.fn> }
    ).ensureClientFor;
    const request = vi.fn();
    (
      host as unknown as { utilityClientFor: (h: string) => unknown }
    ).utilityClientFor = () => ({ request });
    ensure.mockResolvedValueOnce(undefined);
    request.mockResolvedValueOnce({ resolvedPath: "/repo", dirs: ["src", "docs"] });

    await host.handleWebviewMessage({
      command: "desktopListRemoteDir",
      host: "ssh-1",
      path: "~",
      requestId: "d1",
    });
    expect(lastMessage("desktopRemoteDirList")).toEqual({
      command: "desktopRemoteDirList",
      host: "ssh-1",
      requestId: "d1",
      resolvedPath: "/repo",
      dirs: ["src", "docs"],
    });

    ensure.mockResolvedValueOnce(undefined);
    request.mockRejectedValueOnce(new Error("ssh tunnel closed"));
    await host.handleWebviewMessage({
      command: "desktopListRemoteDir",
      host: "ssh-1",
      path: "/repo",
      requestId: "d2",
    });
    expect(lastMessage("desktopRemoteDirList")).toEqual({
      command: "desktopRemoteDirList",
      host: "ssh-1",
      requestId: "d2",
      error: "ssh tunnel closed",
    });

    // Local / empty requests are ignored (no reply).
    const before = messagesFor("desktopRemoteDirList").length;
    await host.handleWebviewMessage({
      command: "desktopListRemoteDir",
      host: LOCAL_HOST,
      path: "/repo",
      requestId: "d3",
    });
    expect(messagesFor("desktopRemoteDirList")).toHaveLength(before);
  });

  it("validates a remote workdir before activating it on that host", async () => {
    const host = makeHost();
    setSshConnections([{ id: "ssh-1", name: "Box", host: "dev@box" }]);
    const activate = vi.fn(async () => {});
    (host as unknown as { activateWorkdir: unknown }).activateWorkdir = activate;

    const pathExists = vi.fn();
    (host as unknown as { pathExistsOn: unknown }).pathExistsOn = pathExists;

    pathExists.mockResolvedValueOnce(true);
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "ssh-1",
      path: "/repo",
    });
    expect(activate).toHaveBeenCalledWith({ host: "ssh-1", dir: "/repo" });

    pathExists.mockResolvedValueOnce(false);
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "ssh-1",
      path: "/missing",
    });
    expect(activate).toHaveBeenCalledTimes(1);
    let toast = messagesFor("showToast").pop() as {
      toast?: { type?: string; message?: string };
    };
    expect(toast?.toast?.message).toBe("Remote directory not found: /missing");

    pathExists.mockRejectedValueOnce(
      new RemoteHostUnreachableError("ssh-1", new Error("timeout")),
    );
    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "ssh-1",
      path: "/repo",
    });
    toast = messagesFor("showToast").pop() as {
      toast?: { type?: string; message?: string };
    };
    expect(toast?.toast?.message).toBe(
      "Cannot connect to Box, directory not verified",
    );

    await host.handleWebviewMessage({
      command: "desktopSelectRemotePath",
      host: "nope",
      path: "/repo",
    });
    toast = messagesFor("showToast").pop() as {
      toast?: { type?: string; message?: string };
    };
    expect(toast?.toast?.message).toBe("Unknown host: nope");
    expect(activate).toHaveBeenCalledTimes(1);
  });
});
