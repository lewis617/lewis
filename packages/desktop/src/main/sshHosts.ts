/**
 * Local-host identity used by desktop session, pane and workdir bookkeeping.
 *
 * S1 不移植远程 SSH / WSL 能力（推迟到 S5）；这里只保留本机哨兵值与最小
 * display helper，避免 UI/会话索引里的 host 字段失去统一取值来源。
 */

/** Sentinel host name for local (non-remote) sessions. */
export const LOCAL_HOST = "local";

/** Display label for a host id. Only the local host exists in S1. */
export function hostDisplayLabel(host: string): string {
  return host === LOCAL_HOST ? "本机" : host;
}

/** S1 has no persisted SSH connections; reserved for S5. */
export function isSshConnectionId(_id: string): boolean {
  return false;
}

/** S1 has no persisted SSH connections; reserved for S5. */
export function findSshConnection(_id: string): undefined {
  return undefined;
}
