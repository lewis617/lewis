/**
 * Persistent anonymous ID for telemetry.
 *
 * Stored in ~/.lewis/config.json as { anonymousId: "..." }.
 * Generated once on first run (32-byte random hex) and reused thereafter.
 * Falls back to an in-memory ID if file I/O fails.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "fs";
import * as os from "os";
import * as path from "path";
import { randomBytes } from "crypto";

let _anonymousId: string | undefined;

export function getOrCreateAnonymousId(): string {
  if (_anonymousId) return _anonymousId;

  try {
    const configPath = path.join(os.homedir(), ".lewis", "config.json");
    if (existsSync(configPath)) {
      const content = readFileSync(configPath, "utf-8");
      const config = JSON.parse(content) as { anonymousId?: string };
      if (config.anonymousId) {
        _anonymousId = config.anonymousId;
        return _anonymousId;
      }
    }

    // Generate and persist
    _anonymousId = randomBytes(32).toString("hex");
    const lewisDir = path.dirname(configPath);
    if (!existsSync(lewisDir)) {
      mkdirSync(lewisDir, { recursive: true });
    }
    const existing = existsSync(configPath)
      ? (JSON.parse(readFileSync(configPath, "utf-8")) as Record<
          string,
          unknown
        >)
      : {};
    writeFileSync(
      configPath,
      JSON.stringify({ ...existing, anonymousId: _anonymousId }, null, 2),
      "utf-8",
    );
    chmodSync(configPath, 0o600);
  } catch {
    // File I/O failed — use in-memory fallback
    _anonymousId = randomBytes(32).toString("hex");
  }

  return _anonymousId;
}

/** @internal — reset anonymous ID cache for testing only */
export function __resetAnonymousIdForTesting(): void {
  _anonymousId = undefined;
}
