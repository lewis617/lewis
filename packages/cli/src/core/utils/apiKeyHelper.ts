/**
 * Dynamic API key — run a configured command and use its stdout as the token.
 *
 * A gateway that issues short-lived tokens (they expire and are re-minted by a
 * local script) cannot be served by a static `LEWIS_API_KEY`: the token has to
 * be rotated without restarting a long-lived daemon session. So the config
 * names a *command* (`apiKeyHelper` in `~/.lewis/settings.json`), its stdout
 * is the token, and the result is cached with a TTL that is refreshed in the
 * background before the next request. Aligned with Claude Code's
 * `apiKeyHelper` / `getApiKeyFromApiKeyHelper`.
 *
 * Credential discipline: stdout **is** the credential. It never reaches a log
 * line, an error message or a test snapshot — failure logs carry the failure
 * kind and exit code only. stderr is kept on the error object as diagnostic
 * context and is deliberately not logged.
 */

import { logger } from "./globalLogger.js";
import { runShellHelperCommand } from "./helperCommand.js";

/** How long a single helper run may take before it is killed. */
export const API_KEY_HELPER_TIMEOUT_MS = 30_000;

/** How long a successful token stays fresh before the helper is re-run. */
export const DEFAULT_API_KEY_HELPER_TTL = 5 * 60 * 1000;

/** Env override for the cache TTL in milliseconds (a non-negative integer). */
export const API_KEY_HELPER_TTL_ENV = "LEWIS_API_KEY_HELPER_TTL_MS";

/** Maximum token length accepted from helper stdout (code points). */
export const API_KEY_HELPER_MAX_TOKEN_LENGTH = 16_384;

/** Maximum amount of helper stderr kept in error messages/log lines. */
export const API_KEY_HELPER_STDERR_MAX_LENGTH = 500;

/**
 * How long a cold failure is remembered before the helper is run again.
 *
 * Claude Code caches a failure sentinel for the full token TTL because its
 * reader returns the sentinel instead of throwing; here a failed cold call
 * throws `ApiKeyHelperError` to the caller, so a short backoff window is enough
 * to coalesce retry storms while still letting a fixed/transiently-failing
 * helper recover within seconds (not minutes).
 */
export const API_KEY_HELPER_FAILURE_BACKOFF_MS = 5_000;

/** Why a helper run produced no usable token. */
export type ApiKeyHelperFailureKind =
  | "timeout"
  | "exit_code"
  | "killed"
  | "spawn_failed"
  | "empty_output"
  | "invalid_output";

/** A helper run that produced no usable token. */
export class ApiKeyHelperError extends Error {
  readonly kind: ApiKeyHelperFailureKind;
  readonly exitCode?: number;
  /** The command's stderr — diagnostic context, never logged by this module. */
  readonly stderr?: string;

  constructor(
    kind: ApiKeyHelperFailureKind,
    message: string,
    options?: { exitCode?: number; stderr?: string },
  ) {
    super(message);
    this.name = "ApiKeyHelperError";
    this.kind = kind;
    this.exitCode = options?.exitCode;
    this.stderr = options?.stderr;
  }
}

export interface ApiKeyHelperCallOptions {
  /** Working directory for the helper process (default: `process.cwd()`). */
  cwd?: string;
  /** Extra environment for the helper process (merged over `process.env`). */
  env?: Record<string, string>;
  /** Per-run timeout (default {@link API_KEY_HELPER_TIMEOUT_MS}). */
  timeoutMs?: number;
}

interface ApiKeyHelperCache {
  value: string;
  fetchedAt: number;
  command: string;
}

interface ApiKeyHelperInflight {
  command: string;
  promise: Promise<string | null>;
}

interface CachedApiKeyHelperFailure {
  command: string;
  failedAt: number;
  kind: ApiKeyHelperFailureKind;
  message: string;
  exitCode?: number;
  stderr?: string;
}

// Module-level cache, per process / worker. Stale-while-revalidate semantics:
let cache: ApiKeyHelperCache | null = null;
let inflight: ApiKeyHelperInflight | null = null;
// Cold-failure negative cache so a broken helper is not forked on every call.
let failureCache: CachedApiKeyHelperFailure | null = null;
// Bumped on clearApiKeyHelperCache() — an orphaned run checks its captured
// epoch before touching module state so a settings change or 401-retry
// mid-flight can't clobber the newer cache/inflight.
let epoch = 0;
let lastFailureSignature: string | undefined;

/** Read the cache TTL, letting `LEWIS_API_KEY_HELPER_TTL_MS` override it. */
export function calculateApiKeyHelperTtl(): number {
  const raw = process.env[API_KEY_HELPER_TTL_ENV];
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0) {
      return parsed;
    }
    logger.debug(
      `Ignoring invalid ${API_KEY_HELPER_TTL_ENV} value: expected a non-negative integer`,
    );
  }
  return DEFAULT_API_KEY_HELPER_TTL;
}

/** Trim helper stderr and cap it at 500 characters (never include stdout). */
function truncateStderr(stderr: string | undefined): string | undefined {
  const trimmed = stderr?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= API_KEY_HELPER_STDERR_MAX_LENGTH) return trimmed;
  let end = API_KEY_HELPER_STDERR_MAX_LENGTH;
  const lastCodeUnit = trimmed.charCodeAt(end - 1);
  // Do not split a surrogate pair when truncating.
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end -= 1;
  return trimmed.slice(0, end);
}

function appendStderr(message: string, stderr: string | undefined): string {
  return stderr ? `${message}: ${stderr}` : message;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

/**
 * Validate the trimmed stdout as a token safe to put in an HTTP auth header.
 *
 * Port of Claude Code 2.1.337's `Zcc` check (max length 16384, printable ASCII
 * only): reject line breaks, NUL, whitespace, control characters, non-ASCII
 * characters, and over-long output. The returned reason only names the failure
 * kind and position/length, never the token itself.
 */
function describeInvalidApiKeyToken(token: string): string | null {
  const lineBreakIndex = token.search(/[\r\n]/);
  if (lineBreakIndex !== -1) {
    const position = codePointLength(token.slice(0, lineBreakIndex)) + 1;
    return `it contains a line break at character ${position}`;
  }

  let position = 0;
  for (const character of token) {
    position++;
    const code = character.codePointAt(0) ?? 0;
    if (code === 0) return `it contains a NUL byte at character ${position}`;
    if (code === 32 || code === 9) {
      return `it contains whitespace at character ${position}`;
    }
    if (code < 32 || code === 127) {
      return `it contains a control character at character ${position}`;
    }
    if (code > 126) {
      return `it contains a non-ASCII character at character ${position}`;
    }
  }

  const length = codePointLength(token);
  if (length > API_KEY_HELPER_MAX_TOKEN_LENGTH) {
    return `it is ${length} characters long (limit ${API_KEY_HELPER_MAX_TOKEN_LENGTH})`;
  }
  return null;
}

/** Run the helper command and return its trimmed stdout as the token. */
async function executeApiKeyHelper(
  command: string,
  options: ApiKeyHelperCallOptions,
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? API_KEY_HELPER_TIMEOUT_MS;
  const result = await runShellHelperCommand(command, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs,
  });
  const stderr = truncateStderr(result.stderr);

  if (result.spawnError) {
    throw new ApiKeyHelperError(
      "spawn_failed",
      appendStderr(
        `could not be started: ${result.spawnError.message}`,
        stderr,
      ),
      { stderr },
    );
  }
  if (result.timedOut) {
    throw new ApiKeyHelperError(
      "timeout",
      appendStderr(`timed out after ${timeoutMs}ms`, stderr),
      { stderr },
    );
  }
  if (result.exitCode !== 0) {
    throw new ApiKeyHelperError(
      result.exitCode === null ? "killed" : "exit_code",
      appendStderr(
        result.exitCode === null
          ? "was killed"
          : `exited with code ${result.exitCode}`,
        stderr,
      ),
      { exitCode: result.exitCode ?? undefined, stderr },
    );
  }

  // stdout is the credential — keep it in this scope, never in a message.
  const token = result.stdout.trim();
  if (!token) {
    throw new ApiKeyHelperError(
      "empty_output",
      appendStderr("did not write a token to stdout", stderr),
      { stderr },
    );
  }

  const invalidReason = describeInvalidApiKeyToken(token);
  if (invalidReason) {
    throw new ApiKeyHelperError(
      "invalid_output",
      appendStderr(
        `returned output that cannot be used as an API key: ${invalidReason}. The script must print only the key to stdout.`,
        stderr,
      ),
      { stderr },
    );
  }
  return token;
}

function reportFailure(
  error: ApiKeyHelperError,
  hasCachedToken: boolean,
): void {
  const signature = `${error.kind}:${error.exitCode ?? ""}`;
  if (lastFailureSignature === signature) return;
  lastFailureSignature = signature;
  const detail = [
    `kind=${error.kind}`,
    error.exitCode !== undefined ? `exit=${error.exitCode}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const stderr = error.stderr ? `: ${error.stderr}` : "";
  logger.warn(
    hasCachedToken
      ? `apiKeyHelper failed (${detail}); reusing the last token it returned${stderr}`
      : `apiKeyHelper failed (${detail})${stderr}`,
  );
}

async function runAndCache(
  command: string,
  isCold: boolean,
  startEpoch: number,
  options: ApiKeyHelperCallOptions,
): Promise<string | null> {
  try {
    const value = await executeApiKeyHelper(command, options);
    if (startEpoch !== epoch) {
      // Orphaned by a clear / command change while this run was in flight.
      return value;
    }
    cache = { value, fetchedAt: Date.now(), command };
    failureCache = null;
    lastFailureSignature = undefined;
    logger.debug("apiKeyHelper refreshed the API key");
    return value;
  } catch (error) {
    const failure =
      error instanceof ApiKeyHelperError
        ? error
        : new ApiKeyHelperError("spawn_failed", String(error));
    if (startEpoch !== epoch) {
      if (isCold) throw failure;
      return cache?.value ?? "";
    }
    reportFailure(failure, cache !== null);
    if (!isCold && cache && cache.command === command) {
      // Stale-while-revalidate: keep serving the working token and bump the
      // timestamp so a broken helper is not hammered on every request.
      cache = { ...cache, fetchedAt: Date.now() };
      return cache.value;
    }
    if (isCold) {
      // Negative cache for a cold failure: callers still get the thrown
      // ApiKeyHelperError, but repeated calls within the backoff window do not
      // fork the helper again.
      failureCache = {
        command,
        failedAt: Date.now(),
        kind: failure.kind,
        message: failure.message,
        exitCode: failure.exitCode,
        stderr: failure.stderr,
      };
    }
    throw failure;
  } finally {
    if (startEpoch === epoch) {
      inflight = null;
    }
  }
}

/**
 * Resolve the API key from the configured helper command.
 *
 * - Cold cache: await the helper, cache the result; concurrent callers share
 *   the same in-flight run.
 * - Fresh cache: return it without running the helper.
 * - Stale cache: return the stale token immediately and refresh once in the
 *   background; the next call sees the new token. A failed background refresh
 *   keeps the old token and bumps the timestamp.
 *
 * Returns `null` when no command is configured.
 */
export async function getApiKeyFromApiKeyHelper(
  command?: string,
  options: ApiKeyHelperCallOptions = {},
): Promise<string | null> {
  const normalized = command?.trim();
  if (!normalized) return null;

  // A changed command is a cache miss — never reuse another command's token.
  if (
    (cache && cache.command !== normalized) ||
    (inflight && inflight.command !== normalized) ||
    (failureCache && failureCache.command !== normalized)
  ) {
    clearApiKeyHelperCache();
  }

  const ttl = calculateApiKeyHelperTtl();
  if (cache) {
    if (Date.now() - cache.fetchedAt < ttl) {
      return cache.value;
    }
    // Stale — return the old token now and refresh in the background.
    if (!inflight) {
      const startEpoch = epoch;
      const promise = runAndCache(normalized, false, startEpoch, options);
      inflight = { command: normalized, promise };
    }
    return cache.value;
  }

  // Cold cache — deduplicate concurrent callers.
  if (inflight) return inflight.promise;
  if (
    failureCache &&
    Date.now() - failureCache.failedAt < API_KEY_HELPER_FAILURE_BACKOFF_MS
  ) {
    throw new ApiKeyHelperError(failureCache.kind, failureCache.message, {
      exitCode: failureCache.exitCode,
      stderr: failureCache.stderr,
    });
  }
  failureCache = null;
  const startEpoch = epoch;
  const promise = runAndCache(normalized, true, startEpoch, options);
  inflight = { command: normalized, promise };
  return promise;
}

/**
 * Sync cache reader — returns the last fetched token without executing the
 * helper. Stale values are returned as-is; `null` means nothing is cached.
 */
export function getApiKeyFromApiKeyHelperCached(): string | null {
  return cache?.value ?? null;
}

/**
 * Drop the cached token and any in-flight run. The epoch bump makes an
 * orphaned run finish without writing its (now outdated) result back.
 */
export function clearApiKeyHelperCache(): void {
  epoch++;
  cache = null;
  inflight = null;
  failureCache = null;
  lastFailureSignature = undefined;
}
