/**
 * Shared model-endpoint transport.
 *
 * Every wire protocol Lewis speaks (`/chat/completions`, `/responses`,
 * `/messages`) is a `POST` of a JSON body to `${baseURL}${path}` whose response
 * is either a JSON document or a `data:`-framed SSE stream. Only the payloads
 * inside differ, so the retry loop, auth headers and SSE reader live here once
 * and the per-protocol clients only supply a path and a response type.
 *
 * Transport-owned request fields: `model` (for retry logging) and `stream`
 * (shapes the return value). Everything else is passed through untouched.
 */

import { logger } from "./globalLogger.js";
import { serializeError } from "./errorUtils.js";
import {
  clearApiKeyHelperCache,
  getApiKeyFromApiKeyHelper,
} from "./apiKeyHelper.js";

const MAX_RETRIES = 10;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 32000;

/** The subset of `GatewayConfig` the transport reads. */
export interface TransportConfig {
  apiKey?: string;
  /** Command whose stdout is the API key, resolved per request (settings `apiKeyHelper`). */
  apiKeyHelper?: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  fetchOptions?: unknown;
  fetch?: unknown;
  sessionId?: string;
}

/**
 * What a request body may carry that the transport itself reads: the model name
 * (for retry logging) and `stream` (shapes the return value). Everything else is
 * passed through to the endpoint untouched.
 */
export interface RequestBody {
  model?: string;
  stream?: boolean;
  [key: string]: unknown;
}

export interface APIResponse<T> {
  data: T;
  response: Response;
}

export interface APIPromise<T> extends Promise<T> {
  withResponse(): Promise<APIResponse<T>>;
}

export interface PostOptions {
  /** Abort signal forwarded to `fetch`. */
  signal?: AbortSignal;
  /** Whether the caller expects an SSE body (`true` yields an async iterable). */
  stream?: boolean;
  /**
   * Protocol headers merged after `defaultHeaders` — the Messages endpoint
   * needs `anthropic-version` and `x-api-key`, Chat Completions needs neither.
   */
  headers?: Record<string, string>;
  /**
   * Prefix for retry/error log lines. Defaults to `"OpenAI API"` so the log
   * corpus for the existing endpoints is unchanged.
   */
  logLabel?: string;
}

function getRetryDelay(
  attempt: number,
  retryAfterHeader: string | null,
): number {
  if (retryAfterHeader) {
    const seconds = parseInt(retryAfterHeader, 10);
    if (!isNaN(seconds)) {
      return seconds * 1000;
    }
  }
  const baseDelay = Math.min(
    BASE_DELAY_MS * Math.pow(2, attempt - 1),
    MAX_DELAY_MS,
  );
  const jitter = Math.random() * 0.25 * baseDelay;
  return baseDelay + jitter;
}

/**
 * Wrap a transport promise in the SDK-shaped `APIPromise`: awaiting it yields
 * the body, `withResponse()` yields the body plus headers.
 */
export function toAPIPromise<T>(
  responsePromise: Promise<APIResponse<unknown>>,
): APIPromise<T> {
  const promise = responsePromise.then(
    (res) => res.data,
  ) as unknown as Promise<T> & {
    withResponse?: () => Promise<APIResponse<T>>;
  };
  promise.withResponse = () => responsePromise as Promise<APIResponse<T>>;
  const apiPromise = promise as APIPromise<T>;
  // Prevent unhandled rejection if only withResponse() is used
  apiPromise.catch((e) => {
    if (!(e instanceof Error && e.name === "AbortError")) {
      logger.error("Unhandled OpenAI promise rejection:", e);
    }
  });
  return apiPromise;
}

/**
 * Build the request headers for one attempt.
 *
 * Static-auth ordering is unchanged from before the helper existed:
 * Content-Type, Bearer (when an apiKey is present), session id, then
 * `defaultHeaders` and per-call `options.headers` (last wins).
 *
 * When the token came from `apiKeyHelper`, the auth headers are applied after
 * the static merge so a stale statically-configured `Authorization` /
 * `x-api-key` cannot mask the fresh token. The Messages endpoint gets the
 * token in `x-api-key` as well as `Authorization: Bearer`; chat/responses
 * only use Bearer.
 */
function buildHeaders(input: {
  staticApiKey?: string;
  helperToken?: string;
  sessionId?: string;
  defaultHeaders?: Record<string, string>;
  optionsHeaders?: Record<string, string>;
  isMessagesPath: boolean;
}): Record<string, string> {
  const {
    staticApiKey,
    helperToken,
    sessionId,
    defaultHeaders,
    optionsHeaders,
    isMessagesPath,
  } = input;

  if (helperToken !== undefined) {
    return {
      "Content-Type": "application/json",
      ...(sessionId ? { "x-session-id": sessionId } : {}),
      ...defaultHeaders,
      ...optionsHeaders,
      Authorization: `Bearer ${helperToken}`,
      ...(isMessagesPath ? { "x-api-key": helperToken } : {}),
    };
  }

  return {
    "Content-Type": "application/json",
    ...(staticApiKey ? { Authorization: `Bearer ${staticApiKey}` } : {}),
    ...(sessionId ? { "x-session-id": sessionId } : {}),
    ...defaultHeaders,
    ...optionsHeaders,
  };
}

/**
 * POST a model request, retrying 429/5xx and network failures with exponential
 * backoff (honouring `retry-after`). Only the phase before response headers
 * arrive is retried — a body that dies mid-stream is the caller's problem, and
 * every caller answers it with a non-streaming re-issue.
 */
export async function postModelEndpoint(
  config: TransportConfig,
  path: string,
  params: RequestBody,
  options: PostOptions = {},
): Promise<APIResponse<unknown>> {
  const {
    baseURL,
    apiKey,
    apiKeyHelper,
    sessionId,
    defaultHeaders,
    fetchOptions,
    fetch: customFetch,
  } = config;
  const logLabel = options.logLabel ?? "OpenAI API";
  const url = `${baseURL}${path}`;
  const helperCommand = apiKeyHelper?.trim() || undefined;

  const fetchFn = (customFetch as typeof fetch) || fetch;
  let lastError: (Error & { status?: number; body?: unknown }) | undefined;
  let lastRetryAfter: string | null = null;
  // A 401 on a request that used a helper-minted token may refresh **once** —
  // a flag so a permanently rejected token cannot spin the retry loop.
  let authRefreshAttempted = false;
  let pendingImmediateRetry = false;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      if (pendingImmediateRetry) {
        pendingImmediateRetry = false;
      } else {
        const delay = getRetryDelay(attempt, lastRetryAfter);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    // Resolve auth per attempt: with an apiKeyHelper configured the token may
    // have rotated since the previous attempt (or was just invalidated by a
    // 401), and the headers must carry the fresh token rather than a value
    // captured before the loop.
    let helperToken: string | undefined;
    if (apiKey === undefined && helperCommand) {
      try {
        helperToken =
          (await getApiKeyFromApiKeyHelper(helperCommand)) ?? undefined;
      } catch (error) {
        logger.error(`${logLabel} apiKeyHelper failed:`, {
          model: params.model,
          error: serializeError(error),
        });
        throw error;
      }
    }
    const headers = buildHeaders({
      staticApiKey: apiKey,
      helperToken,
      sessionId,
      defaultHeaders,
      optionsHeaders: options.headers,
      isMessagesPath: path === "/messages" || path.endsWith("/messages"),
    });

    let response: Response;
    try {
      response = await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(params),
        signal: options.signal,
        ...(fetchOptions as RequestInit),
      });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        throw e;
      }
      if (attempt < MAX_RETRIES) {
        logger.warn(`${logLabel} network error, retrying...`, {
          model: params.model,
          attempt: attempt + 1,
          error: serializeError(e),
        });
        lastError = e as Error;
        lastRetryAfter = null;
        continue;
      }
      throw e;
    }

    if (response.ok) {
      if (options.stream) {
        return { data: streamSSE(response), response };
      }
      const data = await response.json();
      return { data, response };
    }

    let responseText = "";
    try {
      responseText = await response.text();
    } catch (e) {
      logger.error("Failed to read error response text", {
        error: serializeError(e),
      });
    }

    const error = new Error(
      `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}: ${responseText}`,
    ) as Error & {
      status?: number;
      body?: unknown;
      /** 非 2xx 的响应头，供调用方读取限流等元数据。 */
      headers?: Headers;
    };
    error.status = response.status;
    error.body = responseText;
    error.headers = response.headers;

    // Only a request that actually used the helper token can be fixed by
    // refreshing it: a 401 may simply mean that token expired. Drop the cache
    // and retry immediately once with a freshly minted token. Without a helper
    // token (no helper configured, or an explicit apiKey suppressed it) the
    // 401 keeps its existing non-retryable behaviour.
    if (
      response.status === 401 &&
      helperToken !== undefined &&
      !authRefreshAttempted &&
      attempt < MAX_RETRIES
    ) {
      authRefreshAttempted = true;
      clearApiKeyHelperCache();
      logger.warn(`${logLabel} 401, refreshing API key via helper...`, {
        model: params.model,
        attempt: attempt + 1,
      });
      lastError = error;
      lastRetryAfter = null;
      pendingImmediateRetry = true;
      continue;
    }

    const retryableStatus =
      response.status === 429 ||
      (response.status >= 500 && response.status !== 501);
    if (retryableStatus && attempt < MAX_RETRIES) {
      lastRetryAfter = response.headers.get("retry-after");
      logger.warn(`${logLabel} error, retrying...`, {
        model: params.model,
        attempt: attempt + 1,
        status: response.status,
        retryAfter: lastRetryAfter,
      });
      lastError = error;
      continue;
    }

    logger.error(`${logLabel} Error:`, {
      status: response.status,
      statusText: response.statusText,
      body: responseText,
    });
    throw error;
  }
  throw lastError;
}

/**
 * Read a `data:`-framed SSE body. Every endpoint Lewis speaks streams in this
 * envelope — the event name, where a protocol has one, is also a `type` field
 * inside the JSON payload (Anthropic Messages does exactly this), so the parser
 * stays protocol-agnostic and the callers cast.
 */
export async function* streamSSE(response: Response): AsyncIterable<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmedLine = line.trim();
        if (!trimmedLine || !trimmedLine.startsWith("data:")) continue;

        const data = trimmedLine.slice(5).trim();
        if (data === "[DONE]") return;
        if (!data) continue; // Skip empty data lines (keepalive heartbeats)

        try {
          const json = JSON.parse(data);
          yield json;
        } catch (e) {
          logger.error("Failed to parse stream chunk", {
            error: e instanceof Error ? e.message : String(e),
            data,
          });
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
