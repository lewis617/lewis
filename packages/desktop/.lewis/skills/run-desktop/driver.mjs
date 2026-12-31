#!/usr/bin/env node
/**
 * driver.mjs — launch and drive the Lewis desktop app (packages/desktop) over CDP.
 *
 * The app is a plain Electron shell around a local webview (webview/index.html).
 * We spawn it with --remote-debugging-port and talk to the renderer over the
 * Chrome DevTools Protocol using Node's built-in WebSocket — no Playwright, no
 * screen-recording permission, no xvfb (this repo runs on macOS).
 *
 * Usage (from packages/desktop):
 *   node .lewis/skills/run-desktop/driver.mjs launch
 *   node .lewis/skills/run-desktop/driver.mjs eval 'document.title'
 *   node .lewis/skills/run-desktop/driver.mjs shot /tmp/lewis.png
 *   node .lewis/skills/run-desktop/driver.mjs click '.some-selector'
 *   node .lewis/skills/run-desktop/driver.mjs type 'textarea' 'hello'
 *   node .lewis/skills/run-desktop/driver.mjs key Enter
 *   node .lewis/skills/run-desktop/driver.mjs wait '.some-selector'
 *   node .lewis/skills/run-desktop/driver.mjs targets
 *   node .lewis/skills/run-desktop/driver.mjs status
 *   node .lewis/skills/run-desktop/driver.mjs quit
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import electron from "electron";

const UNIT_DIR = path.resolve(import.meta.dirname, "../../..");
const STATE_PATH = path.join(os.tmpdir(), "lewis-desktop-driver.json");
const LOG_PATH = path.join(os.tmpdir(), "lewis-desktop-driver.log");
const DEFAULT_PORT = 9333;

const [cmd, ...args] = process.argv.slice(2);

function port() {
  return Number(process.env.LEWIS_DRIVER_PORT || readState()?.port || DEFAULT_PORT);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return null;
  }
}

function writeState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function stopPid(pid, signal) {
  // Negative pid targets the detached process group (Electron spawns helpers).
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && alive(pid)) {
    await new Promise((r) => setTimeout(r, 200));
  }
  return !alive(pid);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${port()}/json/list`);
  return res.json();
}

async function pageTarget(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets();
      last = targets;
      // The window loads file://.../packages/desktop/webview/index.html; skip
      // devtools:// and other helper targets.
      const page = targets.find(
        (t) => t.type === "page" && /webview\/index\.html/.test(t.url),
      );
      if (page) return page;
    } catch {
      // port not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const urls = last.map((t) => `${t.type} ${t.url}`).join("\n");
  throw new Error(
    `no webview page target on port ${port()} after ${timeoutMs}ms. targets:\n${urls || "(none)"}\nsee ${LOG_PATH}`,
  );
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      const waiter = msg.id && this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
      else waiter.resolve(msg.result ?? {});
    });
    ws.addEventListener("close", () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error("CDP connection closed"));
      }
      this.pending.clear();
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener(
        "error",
        () => reject(new Error(`CDP websocket failed: ${url}`)),
        { once: true },
      );
    });
    return new Cdp(ws);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

async function connect() {
  const target = await pageTarget();
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  return { cdp, target };
}

async function evaluate(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    const detail =
      res.exceptionDetails.exception?.description ??
      res.exceptionDetails.text ??
      "unknown";
    throw new Error(`eval failed: ${detail}`);
  }
  return res.result?.value;
}

function print(value) {
  if (typeof value === "string") console.log(value);
  else console.log(JSON.stringify(value, null, 2));
}

async function launch() {
  const main = path.join(UNIT_DIR, "dist", "main", "index.cjs");
  const webview = path.join(UNIT_DIR, "webview", "index.html");
  for (const file of [main, webview]) {
    if (!fs.existsSync(file)) {
      throw new Error(
        `missing ${path.relative(UNIT_DIR, file)} — build first: pnpm run build:desktop (from the repo root)`,
      );
    }
  }
  // A second Electron process would only focus the first one (single instance
  // lock), so a stale instance has to go before the debug port can bind.
  const prev = readState();
  if (prev?.pid && alive(prev.pid)) {
    // A pid can be alive while the app is already shutting down (e.g. after
    // pkill); only reuse it if the debug port actually answers.
    const reused = await pageTarget(3000).catch(() => null);
    if (reused) {
      print({ pid: prev.pid, port: prev.port, url: reused.url, title: reused.title });
      return;
    }
    console.log(`pid ${prev.pid} is alive but not answering on port ${port()} — restarting it`);
    stopPid(prev.pid, "SIGTERM");
    if (!(await waitForExit(prev.pid, 5000))) stopPid(prev.pid, "SIGKILL");
    fs.rmSync(STATE_PATH, { force: true });
  }

  delete process.env.ELECTRON_RUN_AS_NODE;
  const logFd = fs.openSync(LOG_PATH, "w");
  const child = spawn(
    electron,
    [UNIT_DIR, "--no-sandbox", `--remote-debugging-port=${port()}`],
    { cwd: UNIT_DIR, detached: true, stdio: ["ignore", logFd, logFd] },
  );
  child.unref();
  writeState({ pid: child.pid, port: port(), startedAt: new Date().toISOString() });

  const target = await pageTarget();
  // The React tree mounts a moment after the page target exists; wait for it
  // so the first screenshot is not a blank frame.
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  const deadline = Date.now() + 30000;
  let mounted = 0;
  while (Date.now() < deadline) {
    mounted = await evaluate(
      cdp,
      "document.querySelector('#root')?.childElementCount ?? -1",
    ).catch(() => -1);
    if (mounted > 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  cdp.close();
  print({
    pid: child.pid,
    port: port(),
    url: target.url,
    title: target.title,
    rootChildren: mounted,
    log: LOG_PATH,
  });
}

async function quit() {
  const state = readState();
  if (!state?.pid) {
    console.log("no driver instance recorded");
    return;
  }
  if (alive(state.pid)) {
    stopPid(state.pid, "SIGTERM");
    if (!(await waitForExit(state.pid, 5000))) stopPid(state.pid, "SIGKILL");
  }
  fs.rmSync(STATE_PATH, { force: true });
  console.log(`stopped pid ${state.pid}`);
}

async function withCdp(fn) {
  const { cdp, target } = await connect();
  try {
    await fn(cdp, target);
  } finally {
    cdp.close();
  }
}

const commands = {
  async launch() {
    await launch();
  },

  async status() {
    const state = readState();
    const running = Boolean(state?.pid && alive(state.pid));
    let targets = [];
    try {
      targets = await listTargets();
    } catch {
      // port closed
    }
    const pages = targets
      .filter((t) => t.type === "page")
      .map((t) => ({ title: t.title, url: t.url }));
    print({ state, running, port: port(), pages });
  },

  async targets() {
    const targets = await listTargets();
    print(
      targets.map((t) => ({
        type: t.type,
        title: t.title,
        url: t.url,
        ws: t.webSocketDebuggerUrl,
      })),
    );
  },

  async eval() {
    const expression = args[0] === "-" ? fs.readFileSync(0, "utf8") : args[0];
    if (!expression) throw new Error("usage: driver.mjs eval '<js expression>' | -");
    await withCdp(async (cdp) => {
      print(await evaluate(cdp, expression));
    });
  },

  async shot() {
    const out = path.resolve(args[0] || path.join(os.tmpdir(), "lewis-shot.png"));
    await withCdp(async (cdp) => {
      await cdp.send("Page.enable");
      const { data } = await cdp.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      const buf = Buffer.from(data, "base64");
      fs.writeFileSync(out, buf);
      const size = await evaluate(
        cdp,
        "JSON.stringify({w: innerWidth, h: innerHeight, dpr: devicePixelRatio})",
      );
      print({ shot: out, bytes: buf.length, viewport: JSON.parse(size) });
    });
  },

  async click() {
    const selector = args[0];
    if (!selector) throw new Error("usage: driver.mjs click '<css selector>'");
    await withCdp(async (cdp) => {
      const result = await evaluate(
        cdp,
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; el.scrollIntoView({block: 'center'}); el.click(); return 'clicked'; })()`,
      );
      if (result !== "clicked") throw new Error(`no element matches ${selector}`);
      console.log(`clicked ${selector}`);
    });
  },

  async type() {
    const [selector, ...rest] = args;
    const text = rest.join(" ");
    if (!selector || !text) throw new Error("usage: driver.mjs type '<selector>' 'text'");
    await withCdp(async (cdp) => {
      const focused = await evaluate(
        cdp,
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; el.focus(); return 'focused'; })()`,
      );
      if (focused !== "focused") throw new Error(`no element matches ${selector}`);
      await cdp.send("Input.insertText", { text });
      console.log(`typed ${text.length} chars into ${selector}`);
    });
  },

  async key() {
    const key = args[0];
    if (!key) throw new Error("usage: driver.mjs key Enter|Escape|Tab");
    const codes = {
      Enter: { code: "Enter", keyCode: 13, text: "\r" },
      Escape: { code: "Escape", keyCode: 27 },
      Tab: { code: "Tab", keyCode: 9 },
    };
    const spec = codes[key];
    if (!spec) throw new Error(`unsupported key ${key} (Enter|Escape|Tab)`);
    await withCdp(async (cdp) => {
      const base = {
        key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
      };
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: spec.text });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
      console.log(`pressed ${key}`);
    });
  },

  async wait() {
    const selector = args[0];
    const timeout = Number(args[1] || 20000);
    if (!selector) throw new Error("usage: driver.mjs wait '<css selector>' [timeoutMs]");
    await withCdp(async (cdp) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const found = await evaluate(
          cdp,
          `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
        );
        if (found) {
          console.log(`found ${selector}`);
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`timed out waiting for ${selector}`);
    });
  },

  async quit() {
    await quit();
  },

  async help() {
    console.log(
      [
        "driver.mjs commands (run from packages/desktop):",
        "  launch                      build check + spawn Electron with --remote-debugging-port",
        "  status                      pid / port / open pages",
        "  targets                     raw CDP targets",
        "  eval '<js>' | -             evaluate in the webview renderer (stdin with -)",
        "  shot <out.png>              CDP screenshot of the window contents",
        "  click '<css>'               scroll into view and click",
        "  type '<css>' '<text>'       focus an input and insert text",
        "  key Enter|Escape|Tab        dispatch a key event",
        "  wait '<css>' [timeoutMs]    poll until the element exists",
        "  quit                        stop the launched app",
      ].join("\n"),
    );
  },
};

const run = commands[cmd] ?? commands.help;
run().catch((error) => {
  console.error(`driver error: ${error.message}`);
  process.exit(1);
});
