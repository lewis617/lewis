import fs from "node:fs";

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  workdir?: string;
}

/**
 * Reads `~/.lewis/feishu.json` — `{ "appId": "...", "appSecret": "...", "workdir"?: "..." }`.
 * The optional `workdir` is honored as a fallback for `LEWIS_BRIDGE_WORKDIR`.
 */
export function loadCredentials(credsPath: string): FeishuCredentials {
  let raw: string;
  try {
    raw = fs.readFileSync(credsPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot read Feishu credentials at ${credsPath} (${reason}). ` +
        `Create it with {"appId": "cli_...", "appSecret": "..."} and chmod 600.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Invalid JSON in ${credsPath}: expected {"appId": string, "appSecret": string}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Invalid credentials in ${credsPath}: expected {"appId": string, "appSecret": string}`,
    );
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.appId !== "string" ||
    !record.appId ||
    typeof record.appSecret !== "string" ||
    !record.appSecret
  ) {
    throw new Error(
      `Invalid credentials in ${credsPath}: "appId" and "appSecret" must be non-empty strings`,
    );
  }
  return {
    appId: record.appId,
    appSecret: record.appSecret,
    ...(typeof record.workdir === "string" && record.workdir
      ? { workdir: record.workdir }
      : {}),
  };
}

/** Returns true when the credentials file is readable by group/others. */
export function hasLoosePermissions(credsPath: string): boolean {
  try {
    const mode = fs.statSync(credsPath).mode;
    return (mode & 0o077) !== 0;
  } catch {
    return false;
  }
}
