import { describe, expect, test, vi } from "vitest";
import {
  captureProcessTreeSnapshot,
  collectProcessTreeEntries,
  createProcessTreeOperations,
  createProcessTreeSnapshot,
  isTrackedProcessTreeAlive,
  parseProcessTable,
  readProcessStartToken,
  readProcessStartTokenSync,
  readProcessTable,
  signalProcessTreeSnapshot,
  type ProcessTableEntry,
  type ProcessTreeOperations,
  type ProcessTreeSnapshot,
} from "../../src/stdio/processTree.js";

interface FakeOpsConfig {
  platform?: NodeJS.Platform;
  table?: ProcessTableEntry[];
  failTable?: boolean;
  tokens?: Record<number, string | undefined>;
  alive?: number[];
}

function createFakeOps(config: FakeOpsConfig = {}) {
  const kills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const groupKills: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
  const table = config.table ?? [];
  const tokens = config.tokens ?? {};
  const alive = new Set(config.alive ?? []);
  let failTable = config.failTable ?? false;
  const ops: ProcessTreeOperations = {
    platform: config.platform ?? "linux",
    listProcesses: vi.fn(async () => ({
      entries: table,
      psFailed: failTable,
    })),
    readStartToken: vi.fn(async (pid: number) => tokens[pid]),
    kill: vi.fn((pid: number, signal: NodeJS.Signals) => {
      kills.push({ pid, signal });
    }),
    killGroup: vi.fn((pgid: number, signal: NodeJS.Signals) => {
      groupKills.push({ pgid, signal });
    }),
    isPidAlive: vi.fn((pid: number) => alive.has(pid)),
  };
  return {
    ops,
    kills,
    groupKills,
    tokens,
    alive,
    setFailTable(value: boolean) {
      failTable = value;
    },
  };
}

function snapshotWith(
  rootPid: number,
  leaderToken: string | undefined,
  members: Array<[number, string | undefined]>,
): ProcessTreeSnapshot {
  return {
    ...createProcessTreeSnapshot(rootPid, leaderToken, { excludePid: 999_999 }),
    members: new Map(members),
  };
}

describe("parseProcessTable", () => {
  test("parses usable rows and skips malformed, root, invalid and excluded rows", () => {
    const output = [
      " 1 0 1 1",
      " 123 1 123 123",
      "not a row",
      "124 123 abc 123",
      "125 123 123 bogus",
      "126 123 123",
      "  abc 1 1",
      "127 123 123 123 extra",
      "200 123 123 123",
      "",
    ].join("\n");
    const entries = parseProcessTable(output, { excludePid: 200 });
    expect(entries).toEqual([
      { pid: 123, ppid: 1, pgid: 123, sid: 123 },
      { pid: 126, ppid: 123, pgid: 123 },
    ]);
  });

  test("deduplicates repeated pid rows (last row wins)", () => {
    const entries = parseProcessTable(
      " 123 1 123 123\n 123 1 123 123\n",
      { excludePid: 999 },
    );
    expect(entries).toEqual([{ pid: 123, ppid: 1, pgid: 123, sid: 123 }]);
  });
});

describe("readProcessTable", () => {
  test("uses sid on Linux and sess on macOS", async () => {
    let linuxArgs: readonly string[] | undefined;
    const linuxRun = vi.fn(async (args: readonly string[]) => {
      linuxArgs = args;
      return " 500 400 500 500\n";
    });
    const linuxResult = await readProcessTable({
      platform: "linux",
      runPs: linuxRun,
      excludePid: 999,
    });
    expect(linuxResult).toEqual({
      entries: [{ pid: 500, ppid: 400, pgid: 500, sid: 500 }],
      psFailed: false,
    });
    expect(linuxArgs).toContain("sid=");

    let darwinArgs: readonly string[] | undefined;
    const darwinRun = vi.fn(async (args: readonly string[]) => {
      darwinArgs = args;
      return " 500 400 500 500\n";
    });
    const darwinResult = await readProcessTable({
      platform: "darwin",
      runPs: darwinRun,
      excludePid: 999,
    });
    expect(darwinResult.psFailed).toBe(false);
    expect(darwinArgs).toContain("sess=");
  });

  test("degrades to empty table with psFailed when ps throws, hangs or is empty", async () => {
    await expect(
      readProcessTable({
        platform: "linux",
        excludePid: 999,
        runPs: async () => {
          throw new Error("ps missing");
        },
      }),
    ).resolves.toEqual({ entries: [], psFailed: true });

    await expect(
      readProcessTable({
        platform: "linux",
        excludePid: 999,
        timeoutMs: 20,
        runPs: () => new Promise<string>(() => {}),
      }),
    ).resolves.toEqual({ entries: [], psFailed: true });

    await expect(
      readProcessTable({
        platform: "linux",
        excludePid: 999,
        runPs: async () => "",
      }),
    ).resolves.toEqual({ entries: [], psFailed: true });
  });

  test("is a no-op on Windows and never runs ps", async () => {
    const runPs = vi.fn(async () => "500 400 500 500\n");
    const result = await readProcessTable({
      platform: "win32",
      runPs,
    });
    expect(result).toEqual({ entries: [], psFailed: false });
    expect(runPs).not.toHaveBeenCalled();
  });
});

describe("collectProcessTreeEntries", () => {
  const table: ProcessTableEntry[] = [
    { pid: 10, ppid: 1, pgid: 10, sid: 10 },
    { pid: 11, ppid: 10, pgid: 10, sid: 10 },
    { pid: 12, ppid: 11, pgid: 10, sid: 10 },
    // setsid escape: different pgid/sid, still a ppid descendant of pid 11.
    { pid: 20, ppid: 10, pgid: 20, sid: 20 },
    { pid: 21, ppid: 20, pgid: 20, sid: 20 },
    // same process group, reparented to init (leader already exited).
    { pid: 50, ppid: 1, pgid: 10, sid: 10 },
    { pid: 51, ppid: 50, pgid: 10, sid: 10 },
    // unrelated process reparented to init.
    { pid: 40, ppid: 1, pgid: 40, sid: 40 },
    { pid: 1, ppid: 0, pgid: 1, sid: 1 },
  ];

  test("collects recursive ppid descendants plus same-pgid members, never unrelated pid-1 processes", () => {
    const entries = collectProcessTreeEntries(10, table, {
      pgid: 10,
      excludePid: 999,
    });
    expect(entries.map((entry) => entry.pid).sort((a, b) => a - b)).toEqual([
      10, 11, 12, 20, 21, 50, 51,
    ]);
  });

  test("still finds same-pgid members when the root entry is absent", () => {
    const entries = collectProcessTreeEntries(10, table.slice(5), {
      pgid: 10,
      excludePid: 999,
    });
    expect(entries.map((entry) => entry.pid).sort((a, b) => a - b)).toEqual([
      50, 51,
    ]);
  });

  test("excludes the caller pid and ignores other groups", () => {
    const entries = collectProcessTreeEntries(10, table, {
      pgid: 10,
      excludePid: 11,
    });
    expect(entries.map((entry) => entry.pid)).not.toContain(11);
    expect(entries.map((entry) => entry.pid)).not.toContain(40);
  });
});

describe("captureProcessTreeSnapshot", () => {
  test("full mode records ppid descendants and setsid escapees with start tokens; group mode only same pgid", async () => {
    const table: ProcessTableEntry[] = [
      { pid: 100, ppid: 1, pgid: 100, sid: 100 },
      { pid: 101, ppid: 100, pgid: 100, sid: 100 },
      { pid: 200, ppid: 101, pgid: 200, sid: 200 },
      { pid: 300, ppid: 1, pgid: 300, sid: 300 },
    ];
    const fake = createFakeOps({
      table,
      tokens: { 100: "tok100", 101: "tok101", 200: "tok200" },
    });
    const base = createProcessTreeSnapshot(100, "tok100", {
      excludePid: 999,
    });
    const full = await captureProcessTreeSnapshot(base, fake.ops, {
      mode: "full",
      excludePid: 999,
    });
    expect([...full.members.entries()]).toEqual(
      expect.arrayContaining([
        [100, "tok100"],
        [101, "tok101"],
        [200, "tok200"],
      ]),
    );
    expect(full.members.has(300)).toBe(false);
    expect(full.lastScanFailed).toBe(false);

    const group = await captureProcessTreeSnapshot(base, fake.ops, {
      mode: "group",
      excludePid: 999,
    });
    expect([...group.members.keys()].sort((a, b) => a - b)).toEqual([
      100, 101,
    ]);
  });

  test("never overwrites a previously recorded member token on rescan", async () => {
    const table: ProcessTableEntry[] = [
      { pid: 100, ppid: 1, pgid: 100, sid: 100 },
      { pid: 101, ppid: 100, pgid: 100, sid: 100 },
    ];
    const fake = createFakeOps({
      table,
      tokens: { 100: "tok100", 101: "old-token" },
    });
    const base = createProcessTreeSnapshot(100, "tok100", {
      excludePid: 999,
    });
    const first = await captureProcessTreeSnapshot(base, fake.ops, {
      mode: "full",
      excludePid: 999,
    });
    expect(first.members.get(101)).toBe("old-token");
    fake.tokens[101] = "new-token";
    table.push({ pid: 102, ppid: 101, pgid: 100, sid: 100 });
    fake.tokens[102] = "tok102";
    const second = await captureProcessTreeSnapshot(first, fake.ops, {
      mode: "full",
      excludePid: 999,
    });
    expect(second.members.get(101)).toBe("old-token");
    expect(second.members.get(102)).toBe("tok102");
  });

  test("leader pid reuse marks mismatch and stops adopting the new group", async () => {
    const table: ProcessTableEntry[] = [
      { pid: 100, ppid: 1, pgid: 100, sid: 100 },
      { pid: 105, ppid: 100, pgid: 100, sid: 100 },
    ];
    const fake = createFakeOps({
      table,
      tokens: { 100: "reused-token", 105: "tok105" },
    });
    const base = createProcessTreeSnapshot(100, "original-token", {
      excludePid: 999,
    });
    const captured = await captureProcessTreeSnapshot(base, fake.ops, {
      mode: "full",
      excludePid: 999,
    });
    expect(captured.leaderTokenMismatch).toBe(true);
    expect(captured.members.has(105)).toBe(false);
    expect(captured.members.get(100)).toBe("original-token");
  });

  test("leader gone keeps same-pgid members (reparented) for individual cleanup", async () => {
    const table: ProcessTableEntry[] = [
      { pid: 101, ppid: 1, pgid: 100, sid: 100 },
      { pid: 105, ppid: 1, pgid: 200, sid: 200 },
    ];
    const fake = createFakeOps({
      table,
      tokens: { 101: "tok101", 105: "tok105" },
    });
    const base = createProcessTreeSnapshot(100, "tok100", {
      excludePid: 999,
    });
    const captured = await captureProcessTreeSnapshot(base, fake.ops, {
      mode: "group",
      excludePid: 999,
    });
    expect(captured.leaderTokenMismatch).toBe(false);
    expect(captured.members.get(101)).toBe("tok101");
    expect(captured.members.has(105)).toBe(false);
  });

  test("ps failure keeps the existing members and marks lastScanFailed", async () => {
    const table: ProcessTableEntry[] = [
      { pid: 100, ppid: 1, pgid: 100, sid: 100 },
      { pid: 101, ppid: 100, pgid: 100, sid: 100 },
    ];
    const fake = createFakeOps({
      table,
      tokens: { 100: "tok100", 101: "tok101" },
    });
    const base = createProcessTreeSnapshot(100, "tok100", {
      excludePid: 999,
    });
    const first = await captureProcessTreeSnapshot(base, fake.ops, {
      mode: "full",
      excludePid: 999,
    });
    fake.setFailTable(true);
    const failed = await captureProcessTreeSnapshot(first, fake.ops, {
      mode: "full",
      excludePid: 999,
    });
    expect(failed.lastScanFailed).toBe(true);
    expect(failed.members.get(101)).toBe("tok101");
  });

  test("discovers the leader token when none was known yet", async () => {
    const table: ProcessTableEntry[] = [
      { pid: 100, ppid: 1, pgid: 100, sid: 100 },
    ];
    const fake = createFakeOps({
      table,
      tokens: { 100: "tok100" },
    });
    const base = createProcessTreeSnapshot(100, undefined, {
      excludePid: 999,
    });
    const captured = await captureProcessTreeSnapshot(base, fake.ops, {
      mode: "full",
      excludePid: 999,
    });
    expect(captured.leaderToken).toBe("tok100");
    expect(captured.members.get(100)).toBe("tok100");
  });
});

describe("signalProcessTreeSnapshot", () => {
  test("signals the group and every token-matched member, including setsid escapees", async () => {
    const fake = createFakeOps({
      tokens: { 100: "tok100", 101: "tok101", 200: "tok200" },
    });
    const snapshot = snapshotWith(100, "tok100", [
      [100, "tok100"],
      [101, "tok101"],
      [200, "tok200"],
    ]);
    const result = await signalProcessTreeSnapshot(
      snapshot,
      "SIGTERM",
      fake.ops,
      { excludePid: 999 },
    );
    expect(result.groupSignaled).toBe(true);
    expect(fake.groupKills).toEqual([{ pgid: 100, signal: "SIGTERM" }]);
    expect(fake.kills.map((entry) => entry.pid).sort((a, b) => a - b)).toEqual([
      101, 200,
    ]);
    expect(result.signaledPids.sort((a, b) => a - b)).toEqual([101, 200]);
  });

  test("never signals the group or leader when the leader pid was reused", async () => {
    const fake = createFakeOps({
      tokens: { 100: "reused-token" },
    });
    const snapshot = snapshotWith(100, "tok100", [[100, "tok100"]]);
    const result = await signalProcessTreeSnapshot(
      snapshot,
      "SIGKILL",
      fake.ops,
      { excludePid: 999 },
    );
    expect(result.leaderTokenMismatch).toBe(true);
    expect(result.groupSignaled).toBe(false);
    expect(fake.groupKills).toEqual([]);
    expect(fake.kills).toEqual([]);
    expect(result.skippedPids).toContain(100);
  });

  test("skips individual members whose start token changed (pid reuse)", async () => {
    const fake = createFakeOps({
      tokens: { 100: "tok100", 101: "reused", 102: "tok102" },
    });
    const snapshot = snapshotWith(100, "tok100", [
      [100, "tok100"],
      [101, "tok101"],
      [102, "tok102"],
    ]);
    const result = await signalProcessTreeSnapshot(
      snapshot,
      "SIGKILL",
      fake.ops,
      { excludePid: 999 },
    );
    expect(fake.kills.map((entry) => entry.pid)).toEqual([102]);
    expect(result.skippedPids).toContain(101);
  });

  test("leader already gone still cleans same-pgid members individually", async () => {
    const fake = createFakeOps({
      tokens: { 101: "tok101", 102: "tok102" },
    });
    const snapshot = snapshotWith(100, "tok100", [
      [100, "tok100"],
      [101, "tok101"],
      [102, "tok102"],
    ]);
    const result = await signalProcessTreeSnapshot(
      snapshot,
      "SIGTERM",
      fake.ops,
      { excludePid: 999 },
    );
    expect(result.leaderTokenMismatch).toBe(false);
    expect(result.groupSignaled).toBe(false);
    expect(fake.groupKills).toEqual([]);
    expect(fake.kills.map((entry) => entry.pid).sort((a, b) => a - b)).toEqual([
      101, 102,
    ]);
    expect(result.skippedPids).toContain(100);
  });

  test("onlyPids with group disabled re-signals just newly discovered pids", async () => {
    const fake = createFakeOps({
      tokens: { 101: "tok101", 102: "tok102" },
    });
    const snapshot = snapshotWith(100, "tok100", [
      [100, "tok100"],
      [101, "tok101"],
      [102, "tok102"],
    ]);
    const result = await signalProcessTreeSnapshot(
      snapshot,
      "SIGTERM",
      fake.ops,
      { excludePid: 999, onlyPids: [102], group: false },
    );
    expect(result.groupSignaled).toBe(false);
    expect(fake.kills.map((entry) => entry.pid)).toEqual([102]);
  });

  test("members without tokens fall back to liveness probes", async () => {
    const fake = createFakeOps({ alive: [101] });
    const snapshot = snapshotWith(100, undefined, [
      [100, undefined],
      [101, undefined],
      [102, undefined],
    ]);
    const result = await signalProcessTreeSnapshot(
      snapshot,
      "SIGTERM",
      fake.ops,
      { excludePid: 999 },
    );
    expect(result.groupSignaled).toBe(true);
    expect(fake.kills.map((entry) => entry.pid)).toEqual([101]);
    expect(result.skippedPids).toContain(102);
  });

  test("reports psFailed from the snapshot so the caller can fall back", async () => {
    const fake = createFakeOps({ tokens: { 100: "tok100" } });
    const snapshot: ProcessTreeSnapshot = {
      ...snapshotWith(100, "tok100", [[100, "tok100"]]),
      lastScanFailed: true,
    };
    const result = await signalProcessTreeSnapshot(
      snapshot,
      "SIGTERM",
      fake.ops,
      { excludePid: 999 },
    );
    expect(result.psFailed).toBe(true);
  });

  test("is a no-op on Windows", async () => {
    const fake = createFakeOps({ platform: "win32" });
    const snapshot = snapshotWith(100, "tok100", [[100, "tok100"]]);
    const result = await signalProcessTreeSnapshot(
      snapshot,
      "SIGKILL",
      fake.ops,
      { excludePid: 999 },
    );
    expect(result).toEqual({
      groupSignaled: false,
      signaledPids: [],
      skippedPids: [],
      leaderTokenMismatch: false,
      psFailed: false,
    });
    expect(fake.groupKills).toEqual([]);
    expect(fake.kills).toEqual([]);
  });
});

describe("isTrackedProcessTreeAlive", () => {
  test("uses start tokens to distinguish live process from pid reuse", async () => {
    const fake = createFakeOps({
      tokens: { 100: "tok100", 101: "reused" },
    });
    const snapshot = snapshotWith(100, "tok100", [
      [100, "tok100"],
      [101, "tok101"],
    ]);
    expect(
      await isTrackedProcessTreeAlive(snapshot, fake.ops, {
        excludePid: 999,
      }),
    ).toBe(true);
    fake.tokens[100] = "reused-too";
    expect(
      await isTrackedProcessTreeAlive(snapshot, fake.ops, {
        excludePid: 999,
      }),
    ).toBe(false);
  });

  test("falls back to isPidAlive when a member has no token", async () => {
    const fake = createFakeOps({ alive: [101] });
    const snapshot = snapshotWith(100, undefined, [[101, undefined]]);
    expect(
      await isTrackedProcessTreeAlive(snapshot, fake.ops, {
        excludePid: 999,
      }),
    ).toBe(true);
    fake.alive.delete(101);
    expect(
      await isTrackedProcessTreeAlive(snapshot, fake.ops, {
        excludePid: 999,
      }),
    ).toBe(false);
  });
});

describe("start tokens and operations seams", () => {
  test("readProcessStartTokenSync/async reject unusable pids and Windows", async () => {
    expect(readProcessStartTokenSync(0)).toBeUndefined();
    expect(readProcessStartTokenSync(1)).toBeUndefined();
    expect(readProcessStartTokenSync(process.pid, { platform: "win32" })).toBeUndefined();
    expect(
      await readProcessStartToken(0, { platform: "linux" }),
    ).toBeUndefined();
    expect(
      await readProcessStartToken(process.pid, { platform: "win32" }),
    ).toBeUndefined();
  });

  test("Linux start token reads /proc starttime in sync and async form", async () => {
    if (process.platform !== "linux") return;
    const syncToken = readProcessStartTokenSync(process.pid);
    const asyncToken = await readProcessStartToken(process.pid);
    expect(syncToken).toMatch(/^proc:\d+$/);
    expect(asyncToken).toBe(syncToken);
  });

  test("createProcessTreeOperations keeps real defaults and honours per-seam overrides", async () => {
    const killed: number[] = [];
    const ops = createProcessTreeOperations({
      platform: "linux",
      listProcesses: async () => ({ entries: [], psFailed: true }),
      readStartToken: async () => "tok",
      kill: (pid) => {
        killed.push(pid);
      },
      killGroup: () => {},
      isPidAlive: () => false,
    });
    await expect(ops.listProcesses()).resolves.toEqual({
      entries: [],
      psFailed: true,
    });
    await expect(ops.readStartToken(42)).resolves.toBe("tok");
    ops.kill(42, "SIGTERM");
    expect(killed).toEqual([42]);

    const defaults = createProcessTreeOperations();
    expect(defaults.platform).toBe(process.platform);
    expect(typeof defaults.listProcesses).toBe("function");
    expect(typeof defaults.readStartToken).toBe("function");
    expect(typeof defaults.kill).toBe("function");
    expect(typeof defaults.killGroup).toBe("function");
    expect(typeof defaults.isPidAlive).toBe("function");
  });
});
