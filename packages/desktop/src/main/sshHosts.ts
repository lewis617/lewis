/**
 * SSH host support for the desktop app (S5).
 *
 * Hosts are the desktop app's own connection entries (SshConnection, stored in
 * lewis-desktop.json) — the picker lists those entries, the connection dialog
 * fills them in, and ~/.ssh/config is never written. An entry's "host" field
 * may be a user@hostname target or a plain alias from ~/.ssh/config, in which
 * case ssh itself resolves the rest of the connection parameters at spawn time.
 */

import { execFileAsyncHidden } from "@lewis617/lewis/host";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SHELL_PROBE_TIMEOUT_MS = 15_000;

/** Sentinel host name for local (non-remote) sessions. */
export const LOCAL_HOST = "local";

/**
 * Options applied to every remote ssh invocation. BatchMode forbids password /
 * keyboard-interactive prompts — auth is key/ssh-agent only and fails fast
 * with a usable error. accept-new auto-accepts a host key on first connection.
 * ConnectTimeout bounds an unreachable host.
 */
export const SSH_BASE_OPTIONS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=accept-new",
  "-o",
  "ConnectTimeout=15",
];

/**
 * One saved SSH connection — the picker's unit of remote host management.
 * "id" is the host identity used everywhere else in the app (pane host,
 * session index, recent workdirs), so renaming or re-pointing an entry never
 * orphans the sessions bound to it; "host" is what gets handed to ssh.
 */
export interface SshConnection {
  id: string;
  /** Display name (falls back to "host" when the user leaves it empty). */
  name: string;
  /** user@hostname, a bare hostname, or a ~/.ssh/config alias. */
  host: string;
  /** Explicit port; unset = ssh decides (22 or the config file). */
  port?: number;
  /** Private key path; unset = ssh config / ssh-agent decides. */
  identityFile?: string;
}

/** Fields the connection form submits (id absent = create). */
export interface SshConnectionInput {
  id?: string;
  name?: string;
  host?: string;
  port?: number | string;
  identityFile?: string;
}

/** Normalized form values, ready to be stored under "id". */
export interface SshConnectionDraft {
  id?: string;
  name: string;
  host: string;
  port?: number;
  identityFile?: string;
}

/**
 * The installed entry list. DesktopHost installs it on boot and after every
 * create/update/delete, so the ssh argv builders below can resolve an entry's
 * port/key without threading the store through every call site (terminal, file
 * reads, remote CLI, login-shell probe).
 */
let installedConnections: SshConnection[] = [];

export function setSshConnections(connections: SshConnection[]): void {
  installedConnections = connections.map((connection) => ({ ...connection }));
}

export function getSshConnections(): SshConnection[] {
  return installedConnections.map((connection) => ({ ...connection }));
}

export function findSshConnection(id: string): SshConnection | undefined {
  return installedConnections.find((connection) => connection.id === id);
}

/** Is "id" one of the saved SSH connection entries (vs local / WSL)? */
export function isSshConnectionId(id: string): boolean {
  return installedConnections.some((connection) => connection.id === id);
}

/** Stable, collision-free id for a newly created entry. */
export function newSshConnectionId(): string {
  return (
    "ssh-" +
    Date.now().toString(36) +
    "-" +
    Math.random().toString(36).slice(2, 8)
  );
}

const HOST_CHARS = /^[A-Za-z0-9._:@[\]%~-]+$/;

/**
 * Validate the connection form. The renderer runs the same rules for its inline
 * hints; this one is authoritative — the host never stores an entry the form
 * could not have produced.
 */
export function validateSshConnectionInput(
  input: SshConnectionInput,
  existing: SshConnection[] = installedConnections,
): { ok: true; value: SshConnectionDraft } | { ok: false; error: string } {
  const host = (input.host ?? "").trim();
  if (!host) {
    return {
      ok: false,
      error: "Host is required (user@hostname or an ~/.ssh/config alias)",
    };
  }
  if (/^ssh:\/\//i.test(host)) {
    return { ok: false, error: "Drop the ssh:// prefix — use user@hostname" };
  }
  if (/\s/.test(host)) {
    return { ok: false, error: "Host cannot contain spaces" };
  }
  // "host:2222" (port folded into the host field) is refused: the port has its
  // own input. A colon inside an alias, or an IPv6 literal (fe80::1 / [::1]),
  // is not this shape — only a single colon followed by digits is.
  if (/^(?:[^:@\s]+@)?[^:\s]+:\d+$/.test(host)) {
    return {
      ok: false,
      error:
        "Put the port in the port field; the host field takes a host or alias",
    };
  }
  if (host.startsWith("-")) {
    return { ok: false, error: "Host cannot start with -" };
  }
  if (!HOST_CHARS.test(host)) {
    return {
      ok: false,
      error: "Host may only contain letters, digits, . - _ : @ [ ] % ~",
    };
  }
  const rawPort = input.port;
  let port: number | undefined;
  if (rawPort !== undefined && rawPort !== null && String(rawPort).trim() !== "") {
    const parsed = Number(String(rawPort).trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      return { ok: false, error: "Port must be a number between 1 and 65535" };
    }
    port = parsed;
  }
  const duplicate = existing.find(
    (connection) =>
      connection.id !== input.id && connection.host.trim() === host,
  );
  if (duplicate) {
    return {
      ok: false,
      error:
        "A connection already uses this host: " +
        (duplicate.name || duplicate.host),
    };
  }
  const identityFile = (input.identityFile ?? "").trim() || undefined;
  return {
    ok: true,
    value: {
      id: input.id,
      name: (input.name ?? "").trim() || host,
      host,
      ...(port === undefined ? {} : { port }),
      ...(identityFile === undefined ? {} : { identityFile }),
    },
  };
}

/**
 * ssh argv for a host id: the entry's port/key first, then the target. Ids
 * without an entry (WSL distros never come here; a legacy binding whose entry
 * was deleted may) degrade to the id itself.
 */
function sshTargetArgs(hostId: string): string[] {
  const connection = findSshConnection(hostId);
  if (!connection) return [hostId];
  const args: string[] = [];
  if (connection.port !== undefined) args.push("-p", String(connection.port));
  if (connection.identityFile) args.push("-i", connection.identityFile);
  args.push(connection.host);
  return args;
}

/**
 * Spawn args for the ssh executable targeting "host", running
 * "remoteCommand" on the remote shell. The remote command is passed as ONE
 * argv entry: ssh joins everything after the hostname into a single command
 * string. No "--" separator is used — OpenSSH only supports "--" since 9.3,
 * and older versions would execute it as the first remote token.
 */
export function buildSshSpawnArgs(
  host: string,
  remoteCommand: string,
): string[] {
  return [...SSH_BASE_OPTIONS, ...sshTargetArgs(host), remoteCommand];
}

/**
 * Spawn args for an "ssh -N" forward to the remote daemon socket:
 * localForward:remoteSocket. -N means no remote command — the tunnel just
 * forwards. localForward is the tunnel's local end: a unix socket path on
 * POSIX, or 127.0.0.1:<port> on Windows (Windows OpenSSH cannot bind a local
 * unix socket — its -L parser rejects drive-letter paths like C:\\..., and
 * its AF_UNIX bind rejects drive-less paths — so the desktop forwards to a
 * loopback TCP port there). ExitOnForwardFailure makes ssh exit (instead of
 * idling) when a forward cannot be established, so a missing daemon socket
 * surfaces as a tunnel exit rather than a silent half-open connection.
 * ServerAliveInterval/CountMax send application-level keepalives through the
 * encrypted channel: after a machine sleep the TCP connection is often
 * half-open (no RST/FIN), and only these probes make ssh detect the dead
 * tunnel in bounded time.
 */
export function buildSshTunnelArgs(
  host: string,
  localForward: string,
  remoteSocketPath: string,
): string[] {
  return [
    ...SSH_BASE_OPTIONS,
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    "-N",
    "-L",
    localForward + ":" + remoteSocketPath,
    ...sshTargetArgs(host),
  ];
}

/**
 * Single-quote a string for a remote shell command. ssh joins every argv after
 * the hostname into one remote command line, so any user-supplied path
 * (remote cwd, file paths) must be shell-escaped.
 */
export function shellQuote(s: string): string {
  const Q = "'";
  return Q + s.split(Q).join("'\\''") + Q;
}

/** Per-host login shell, probed once per session and reused for every command. */
const loginShellCache = new Map<string, Promise<string>>();

/** Test-only: drop the per-host login shell cache. */
export function resetRemoteShellCache(): void {
  loginShellCache.clear();
}

/**
 * Resolve the remote user's login shell from passwd (echo $SHELL is set even
 * in a non-interactive session). nvm-style version managers put node/npm on
 * PATH only in interactive rc files (.bashrc/.zshrc), which a plain
 * "ssh host cmd" never loads — so the shell is needed to run every remote
 * command with its full user environment.
 */
export function getRemoteLoginShell(host: string): Promise<string> {
  let cached = loginShellCache.get(host);
  if (!cached) {
    cached = execFileAsyncHidden("ssh", buildSshSpawnArgs(host, "echo $SHELL"), {
      timeout: SHELL_PROBE_TIMEOUT_MS,
    })
      .then(({ stdout }) => (stdout as string).trim() || "/bin/sh")
      .catch(() => "/bin/sh");
    loginShellCache.set(host, cached);
  }
  return cached;
}

/**
 * Wrap a remote command so it runs in the user's login shell:
 * shell -lic 'command'. -l loads .profile/.zprofile, -i loads .bashrc/.zshrc —
 * the combination covers where nvm init lives.
 */
export async function withRemoteLoginShell(
  host: string,
  command: string,
): Promise<string> {
  const shell = await getRemoteLoginShell(host);
  return shell + " -lic " + shellQuote(command);
}

/**
 * Display label for a host id: the connection entry's name, a WSL distro as
 * "<distro> (WSL)", "Local" for the local sentinel, and "<id> (connection
 * deleted)" for an id whose entry is gone.
 */
export function hostDisplayLabel(host: string): string {
  if (host === LOCAL_HOST) return "Local";
  if (host.startsWith("wsl:")) {
    const distro = host.slice("wsl:".length);
    if (distro) return distro + " (WSL)";
  }
  const connection = findSshConnection(host);
  if (connection) return connection.name;
  return host + " (connection deleted)";
}

/**
 * Host aliases from an ssh_config file: concrete Host entries only — wildcards,
 * negations and the "Host *" defaults block are skipped. Used once, when the
 * connection library is first created, so aliases the user already has in
 * ~/.ssh/config show up in the picker without any setup.
 */
export function parseSshConfigHosts(configText: string): string[] {
  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^host\s+(.+)$/i.exec(line);
    if (!match) continue;
    for (const token of match[1].trim().split(/\s+/)) {
      if (!token) continue;
      if (token.includes("*") || token.includes("?") || token.startsWith("!")) {
        continue;
      }
      if (!HOST_CHARS.test(token)) continue;
      if (token === LOCAL_HOST || token.startsWith("wsl:") || token.includes(":")) {
        continue;
      }
      const key = token.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      aliases.push(token);
    }
  }
  return aliases;
}

/** Read host aliases from ~/.ssh/config (or an explicit path); [] on failure. */
export function readSshConfigHosts(configPath?: string): string[] {
  try {
    const file = configPath ?? path.join(os.homedir(), ".ssh", "config");
    return parseSshConfigHosts(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}
