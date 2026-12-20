/**
 * Tests for getTelemetryAttributes — user identity resolution for OTEL.
 *
 * Every machine reports a single anonymous id, no PII.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockGetOrCreateAnonymousId = vi.fn().mockReturnValue("anon-id-fallback");

vi.mock("@core/utils/anonymousId.js", () => ({
  getOrCreateAnonymousId: () => mockGetOrCreateAnonymousId(),
}));

vi.mock("@core/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { getTelemetryAttributes } from "@core/telemetry/attributes.js";

describe("getTelemetryAttributes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockGetOrCreateAnonymousId.mockReturnValue("anon-id-fallback");
  });

  it("returns the anonymous user id", () => {
    const attrs = getTelemetryAttributes();
    expect(attrs).toEqual({ "user.id": "anon-id-fallback" });
    expect(mockGetOrCreateAnonymousId).toHaveBeenCalled();
  });
});
