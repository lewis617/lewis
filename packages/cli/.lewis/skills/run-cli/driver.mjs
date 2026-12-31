#!/usr/bin/env node
/**
 * Driver for the Lewis CLI (an Ink TUI) - runs it inside a detached tmux
 * session so an agent can send keys, read the screen, and take a screenshot.
 *
 * No npm dependencies and no Playwright: only tmux (plus an optional headless
 * Chromium/Edge for turning a capture into a PNG).
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** packages/cli - the unit this skill belongs to (skill dir is <unit>/.lewis/skills/run-cli). */
const UNIT = path.resolve(HERE, "../../..");
const STATE_FILE = path.join(os.tmpdir(), "lewis-cli-driver.json");
const DEFAULT_SESSION = "lewis-cli";
const READY_TEXT = "Type your message";

// tmux key names accepted by "send".
const KEYS = new Set([
  "Enter", "Return", "Escape", "Tab", "BTab", "Space", "BSpace",
  "Up", "Down", "Left", "Right", "Home", "End", "PPage", "NPage",
  "C-c", "C-d", "C-l", "C-a", "C-e", "C-u", "C-k", "C-r",
]);

const HELP = [
  "lewis CLI driver - tmux-backed control of the running TUI",
  "",
  "  launch [--dir <path>] [--size 120x40] [--session <name>] [--from-source]",
  "         [--args \"<cli args>\"] [--env K=V ...] [--no-wait]",
  "      Start the CLI in a detached tmux session (default dir: $PWD).",
  "      Needs dist/bundle/lewis.mjs unless --from-source (tsx, several seconds slower).",
  "  wait <text> [timeoutMs]   Poll until the screen contains <text> (\"re:<regex>\" also works).",
  "  type <text>               Type literal text into the CLI.",
  "  send <key> [key...]       Press named keys: Enter Escape Tab BTab Up Down Left Right C-c ...",
  "  capture [--ansi]          Print the current screen (plain text, or raw ANSI).",
  "  shot [out.png]            Save a PNG (default $TMPDIR/lewis-cli-shot.png) + <out>.ansi beside it.",
  "  fixture                   Create a scratch git repo with an edit + untracked file; prints its path.",
  "  status                    Session, pane size, original dir.",
  "  quit                      Kill the tmux session.",
  "  help                      This text.",
].join("\n") + "\n";

function die(message) {
  process.stderr.write("driver: " + message + "\n");
  process.exit(1);
}

// "driver.mjs capture | head" closes the pipe early; that is not an error.
process.stdout.on("error", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
});

function tmux(args, opts) {
  const check = opts && opts.check;
  const res = spawnSync("tmux", args, { encoding: "utf8" });
  if (res.error) die("tmux failed: " + res.error.message);
  if (check && res.status !== 0) {
    die("tmux " + args.join(" ") + " failed: " + String(res.stderr || "").trim());
  }
  return res;
}

function hasTmux() {
  return spawnSync("tmux", ["-V"], { encoding: "utf8" }).status === 0;
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function sessionAlive(session) {
  return tmux(["has-session", "-t", session]).status === 0;
}

function paneText(session, opts) {
  const args = ["capture-pane", "-t", session, "-p"];
  if (opts && opts.ansi) args.push("-e");
  const res = tmux(args);
  if (res.status !== 0) return "";
  return res.stdout.replace(/\s+$/, "\n");
}

function paneInfo(session) {
  const res = tmux(["display-message", "-p", "-t", session, "#{pane_width}x#{pane_height} #{pane_dead}"]);
  if (res.status !== 0) return null;
  const m = /^(\d+)x(\d+) (\d)$/.exec(res.stdout.trim());
  if (!m) return null;
  return { cols: Number(m[1]), rows: Number(m[2]), dead: m[3] === "1" };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

async function waitFor(session, needle, timeoutMs) {
  const budget = timeoutMs || 20000;
  const deadline = Date.now() + budget;
  const regex = needle.startsWith("re:") ? new RegExp(needle.slice(3)) : null;
  let screen = "";
  for (;;) {
    screen = paneText(session);
    const hit = regex ? regex.test(screen) : screen.includes(needle);
    if (hit) return { ok: true, screen };
    if (Date.now() >= deadline) return { ok: false, screen };
    await sleep(120);
  }
}

function cliEntry() {
  return {
    bin: path.join(UNIT, "bin", "lewis.js"),
    bundle: path.join(UNIT, "dist", "bundle", "lewis.mjs"),
    tsx: path.join(UNIT, "node_modules", ".bin", "tsx"),
  };
}

async function cmdLaunch(argv) {
  if (!hasTmux()) die("tmux is not installed (macOS: brew install tmux, Ubuntu: apt-get install -y tmux)");
  const opts = { dir: process.cwd(), size: "120x40", session: DEFAULT_SESSION, fromSource: false, args: "", env: [], noWait: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") opts.dir = path.resolve(argv[++i]);
    else if (a === "--size") opts.size = argv[++i];
    else if (a === "--session") opts.session = argv[++i];
    else if (a === "--from-source") opts.fromSource = true;
    else if (a === "--args") opts.args = argv[++i];
    else if (a === "--env") opts.env.push(argv[++i]);
    else if (a === "--no-wait") opts.noWait = true;
    else die("launch: unknown option " + a);
  }
  if (!fs.existsSync(opts.dir)) die("launch: --dir does not exist: " + opts.dir);
  const m = /^(\d+)x(\d+)$/.exec(opts.size);
  if (!m) die("launch: --size must look like 120x40");
  const cols = Number(m[1]);
  const rows = Number(m[2]);
  const entryInfo = cliEntry();

  let entry;
  if (opts.fromSource) {
    if (!fs.existsSync(entryInfo.tsx)) die("launch: tsx not found at " + entryInfo.tsx + " - run pnpm install first");
    entry = [entryInfo.tsx, "--tsconfig", path.join(UNIT, "tsconfig.json"), path.join(UNIT, "src", "index.ts")];
  } else {
    if (!fs.existsSync(entryInfo.bundle)) {
      die("launch: dist/bundle/lewis.mjs is missing - build it first: pnpm -F @lewis617/lewis build (or pass --from-source)");
    }
    entry = [process.execPath, entryInfo.bin];
  }

  // A session left over from a previous launch is replaced, not reused.
  if (sessionAlive(opts.session)) tmux(["kill-session", "-t", opts.session]);

  const envPrefix = opts.env.length > 0 ? "env " + opts.env.map(shellQuote).join(" ") : "";
  const command = [
    "cd " + shellQuote(opts.dir) + " &&",
    envPrefix,
    entry.map(shellQuote).join(" "),
    opts.args,
  ].filter(Boolean).join(" ");

  tmux(["new-session", "-d", "-s", opts.session, "-x", String(cols), "-y", String(rows), "-c", opts.dir, command], { check: true });
  // Keep the pane (and its last frame) after the CLI exits, so a crash or a
  // Ctrl-C can still be read back instead of "can't find session".
  tmux(["set-option", "-t", opts.session, "remain-on-exit", "on"]);

  saveState({ session: opts.session, dir: opts.dir, size: opts.size, fromSource: opts.fromSource });

  if (opts.noWait) {
    console.log(JSON.stringify({ session: opts.session, dir: opts.dir, size: opts.size, waited: false }));
    return;
  }
  const res = await waitFor(opts.session, opts.args ? "re:." : READY_TEXT, 30000);
  if (!res.ok) {
    die("launch: the CLI never printed \"" + READY_TEXT + "\" in 30s. Screen:\n" + (res.screen || "(empty)"));
  }
  console.log(JSON.stringify({ session: opts.session, dir: opts.dir, size: opts.size, fromSource: opts.fromSource, ready: true }));
}

async function cmdWait(argv) {
  const state = loadState();
  const session = state.session || DEFAULT_SESSION;
  const needle = argv[0];
  if (!needle) die("wait: needs text to wait for (or re:<regex>)");
  const timeout = argv[1] ? Number(argv[1]) : 20000;
  const res = await waitFor(session, needle, timeout);
  if (!res.ok) die("wait: \"" + needle + "\" did not appear within " + timeout + "ms. Screen:\n" + (res.screen || "(empty)"));
  process.stdout.write(res.screen);
}

function cmdType(argv) {
  const state = loadState();
  const session = state.session || DEFAULT_SESSION;
  const text = argv.join(" ");
  if (!text) die("type: needs text");
  tmux(["send-keys", "-t", session, "-l", "--", text], { check: true });
}

function cmdSend(argv) {
  const state = loadState();
  const session = state.session || DEFAULT_SESSION;
  if (argv.length === 0) die("send: needs at least one key name");
  for (const key of argv) {
    if (!KEYS.has(key)) {
      die("send: unknown key \"" + key + "\" (known: " + [...KEYS].join(" ") + "). Use \"type\" for literal text.");
    }
  }
  tmux(["send-keys", "-t", session, ...argv], { check: true });
}

function cmdCapture(argv) {
  const state = loadState();
  const session = state.session || DEFAULT_SESSION;
  process.stdout.write(paneText(session, { ansi: argv.includes("--ansi") }));
}

// ---------------------------------------------------------------- screenshot

const FG = {
  30: "#3b4048", 31: "#ff6b6b", 32: "#5ddc7a", 33: "#f5d76e", 34: "#6aa9ff",
  35: "#d183e8", 36: "#4dd0e1", 37: "#e5e7eb",
  90: "#6b7280", 91: "#ff8f8f", 92: "#8bf0a0", 93: "#ffe89a", 94: "#9dc2ff",
  95: "#e3a8f5", 96: "#8ce8f5", 97: "#ffffff",
};
const BG = {
  40: "#0f1117", 41: "#7f1d1d", 42: "#14532d", 43: "#78350f", 44: "#1e3a8a",
  45: "#581c87", 46: "#0e7490", 47: "#e5e7eb",
};

function xterm256(n) {
  const base16 = ["#000000", "#800000", "#008000", "#808000", "#000080", "#800080", "#008080", "#c0c0c0",
    "#808080", "#ff0000", "#00ff00", "#ffff00", "#0000ff", "#ff00ff", "#00ffff", "#ffffff"];
  if (n < 16) return base16[n];
  if (n < 232) {
    const i = n - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    const r = steps[Math.floor(i / 36)];
    const g = steps[Math.floor((i % 36) / 6)];
    const b = steps[i % 6];
    return "rgb(" + r + "," + g + "," + b + ")";
  }
  const l = 8 + (n - 232) * 10;
  return "rgb(" + l + "," + l + "," + l + ")";
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** SGR-only ANSI -> HTML (what "tmux capture-pane -e" emits). */
function ansiToHtml(raw) {
  let fg = null, bg = null, bold = false, dim = false, inverse = false;
  const out = [];
  // Built from the escape code instead of a literal: oxlint's
  // no-control-regex rejects \x1b inside a regex literal.
  const re = new RegExp(String.fromCharCode(27) + "\\[([0-9;]*)m", "g");
  let last = 0;
  let m;
  const emit = (text) => {
    if (!text) return;
    const style = [];
    const f = inverse ? bg : fg;
    const b = inverse ? fg : bg;
    if (f) style.push("color:" + f);
    if (b) style.push("background:" + b);
    if (bold) style.push("font-weight:600");
    if (dim) style.push("opacity:.6");
    out.push(style.length ? "<span style=\"" + style.join(";") + "\">" + escapeHtml(text) + "</span>" : escapeHtml(text));
  };
  while ((m = re.exec(raw))) {
    emit(raw.slice(last, m.index));
    last = re.lastIndex;
    const parts = m[1].split(";").map((x) => (x === "" ? 0 : Number(x)));
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p === 0) { fg = null; bg = null; bold = false; dim = false; inverse = false; }
      else if (p === 1) bold = true;
      else if (p === 2) dim = true;
      else if (p === 7) inverse = true;
      else if (p === 22) { bold = false; dim = false; }
      else if (p === 27) inverse = false;
      else if (p === 39) fg = null;
      else if (p === 49) bg = null;
      else if (p >= 30 && p <= 37) fg = FG[p];
      else if (p >= 90 && p <= 97) fg = FG[p];
      else if (p >= 40 && p <= 47) bg = BG[p];
      else if (p >= 100 && p <= 107) bg = BG[p - 60];
      else if (p === 38 || p === 48) {
        const mode = parts[i + 1];
        let value = null;
        if (mode === 5) { value = xterm256(parts[i + 2]); i += 2; }
        else if (mode === 2) { value = "rgb(" + parts[i + 2] + "," + parts[i + 3] + "," + parts[i + 4] + ")"; i += 4; }
        if (p === 38 && value) fg = value;
        if (p === 48 && value) bg = value;
      }
    }
  }
  emit(raw.slice(last));
  return out.join("");
}

function findBrowser() {
  const fromEnv = process.env.LEWIS_SHOT_BROWSER || process.env.CHROME_PATH;
  const candidates = [
    fromEnv,
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  for (const bin of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
    const res = spawnSync("which", [bin], { encoding: "utf8" });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  }
  return null;
}

async function cmdShot(argv) {
  const state = loadState();
  const session = state.session || DEFAULT_SESSION;
  const out = path.resolve(argv[0] || path.join(os.tmpdir(), "lewis-cli-shot.png"));
  const raw = paneText(session, { ansi: true });
  if (!raw.trim()) die("shot: the pane is empty - is the CLI running? (driver.mjs status)");
  const size = paneInfo(session) || { cols: 120, rows: 40 };

  const ansiPath = out.replace(/\.png$/, "") + ".ansi";
  fs.writeFileSync(ansiPath, raw);

  const browser = findBrowser();
  if (!browser) {
    console.log("no headless browser found (set LEWIS_SHOT_BROWSER); wrote " + ansiPath + " only");
    return;
  }

  const CHAR_W = 9.15; // Menlo / DejaVu Sans Mono advance at 15px, in CSS px
  const LINE_H = 22;
  const PAD = 20;
  const width = Math.round(size.cols * CHAR_W + PAD * 2);
  const height = Math.round(size.rows * LINE_H + PAD * 2);
  const html = [
    "<!doctype html>",
    "<html><head><meta charset=\"utf-8\"><style>",
    "html,body{margin:0;background:#0f1117;}",
    "pre{margin:0;padding:" + PAD + "px;font:15px/" + LINE_H + "px Menlo,\"DejaVu Sans Mono\",\"SF Mono\",monospace;color:#e5e7eb;white-space:pre;}",
    "</style></head><body><pre>",
    ansiToHtml(raw.replace(/\s+$/, "")),
    "</pre></body></html>",
  ].join("\n");
  const htmlPath = out.replace(/\.png$/, "") + ".html";
  fs.writeFileSync(htmlPath, html);

  const args = [
    "--headless=new", "--disable-gpu", "--hide-scrollbars",
    "--force-device-scale-factor=2",
    "--screenshot=" + out,
    "--window-size=" + width + "," + height,
    "file://" + htmlPath,
  ];
  const res = spawnSync(browser, args, { encoding: "utf8", timeout: 60000 });
  if (res.status !== 0 || !fs.existsSync(out)) {
    die("shot: " + path.basename(browser) + " failed: " + String(res.stderr || (res.error && res.error.message) || "").trim().split("\n").pop());
  }
  console.log(JSON.stringify({ png: out, ansi: ansiPath, html: htmlPath, cols: size.cols, rows: size.rows }));
}

// ------------------------------------------------------------------- fixture

function cmdFixture() {
  const dir = path.join(os.tmpdir(), "lewis-cli-fixture");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
  git(["init", "-q"]);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\nworld\n");
  git(["add", "-A"]);
  git(["-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-q", "-m", "init"]);
  // One modified tracked file and one untracked file: the two shapes /diff shows.
  fs.writeFileSync(path.join(dir, "README.md"), "hello\nworld\nplus one line\n");
  fs.writeFileSync(path.join(dir, "notes.txt"), "brand new file\n");
  console.log(dir);
}

function cmdStatus() {
  const state = loadState();
  const session = state.session || DEFAULT_SESSION;
  const sessionOpen = sessionAlive(session);
  const pane = sessionOpen ? paneInfo(session) : null;
  console.log(JSON.stringify({
    session,
    // "running" is false once the CLI exits: remain-on-exit keeps the tmux
    // session (and its last frame) alive, so the session alone proves nothing.
    running: Boolean(sessionOpen && pane && !pane.dead),
    dir: state.dir || null,
    requestedSize: state.size || null,
    pane: pane ? { cols: pane.cols, rows: pane.rows } : null,
    fromSource: state.fromSource || false,
    stateFile: STATE_FILE,
  }, null, 2));
}

function cmdQuit() {
  const state = loadState();
  const session = state.session || DEFAULT_SESSION;
  tmux(["kill-session", "-t", session]);
  try { fs.unlinkSync(STATE_FILE); } catch {}
  console.log("killed tmux session " + session);
}

const allArgs = process.argv.slice(2);
const command = allArgs[0];
const rest = allArgs.slice(1);

switch (command) {
  case "launch": await cmdLaunch(rest); break;
  case "wait": await cmdWait(rest); break;
  case "type": cmdType(rest); break;
  case "send": cmdSend(rest); break;
  case "capture": cmdCapture(rest); break;
  case "shot": await cmdShot(rest); break;
  case "fixture": cmdFixture(); break;
  case "status": cmdStatus(); break;
  case "quit": cmdQuit(); break;
  case "help": case "--help": case "-h": case undefined: process.stdout.write(HELP); break;
  default: die("unknown command \"" + command + "\" - run: driver.mjs help");
}
