import { describe, expect, it, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigStore, sanitizeSshConnections } from "../src/main/configStore";

describe("ConfigStore SSH connections", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempFile(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-cfg-ssh-"));
    dirs.push(dir);
    return path.join(dir, "lewis-desktop.json");
  }

  it("sanitizes stored connection libraries", () => {
    expect(sanitizeSshConnections(undefined)).toEqual([]);
    expect(sanitizeSshConnections("nope")).toEqual([]);
    expect(
      sanitizeSshConnections([
        null,
        { id: "", host: "x" },
        { id: "a", host: "" },
        { id: "a", name: "", host: "dev@box", port: 2222, identityFile: " ~/.ssh/id " },
        { id: "a", host: "dup" },
        { id: "b", name: "BadPort", host: "box2", port: 0 },
        { id: "c", name: "BadPort2", host: "box3", port: 70000 },
        { id: "d", name: "Float", host: "box4", port: 22.5 },
        { id: "e", name: "EmptyKey", host: "box5", identityFile: "   " },
      ]),
    ).toEqual([
      { id: "a", name: "dev@box", host: "dev@box", port: 2222, identityFile: "~/.ssh/id" },
      { id: "b", name: "BadPort", host: "box2" },
      { id: "c", name: "BadPort2", host: "box3" },
      { id: "d", name: "Float", host: "box4" },
      { id: "e", name: "EmptyKey", host: "box5" },
    ]);
  });

  it("persists the library and the migrated flag across reloads", () => {
    const file = tempFile();
    const store = new ConfigStore(file);
    expect(store.getSshConnections()).toEqual([]);
    expect(store.getSshConnectionsMigrated()).toBe(false);
    store.setSshConnections(
      [{ id: "ssh-1", name: "Box", host: "dev@box", port: 2200 }],
      true,
    );
    expect(store.getSshConnectionsMigrated()).toBe(true);
    const reloaded = new ConfigStore(file);
    expect(reloaded.getSshConnections()).toEqual([
      { id: "ssh-1", name: "Box", host: "dev@box", port: 2200 },
    ]);
    expect(reloaded.getSshConnectionsMigrated()).toBe(true);
    // Omitting the flag keeps it; an explicit false clears it.
    reloaded.setSshConnections([]);
    expect(reloaded.getSshConnectionsMigrated()).toBe(true);
    reloaded.setSshConnections([], false);
    expect(reloaded.getSshConnectionsMigrated()).toBe(false);
    // Returned list is a copy.
    const list = reloaded.getSshConnections();
    if (list[0]) list[0].name = "mutated";
    expect(reloaded.getSshConnections()).toEqual([]);
  });
});
