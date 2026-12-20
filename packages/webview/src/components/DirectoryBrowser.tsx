/**
 * DirectoryBrowser — remote directory picker used when the focused pane is on
 * an SSH or WSL host (the OS directory dialog only sees local folders).
 *
 * Breadcrumbs + single-level directory list (click to enter, "…" for the
 * parent) + live keyword filter (matches highlighted) + bottom input and
 * "Select this directory" button.
 *
 * The component owns one browsing session (requestId, current path, listing,
 * filter, keyboard selection). The parent owns the host channel:
 *   - `onRequestList(path)` returns this request\u2019s requestId;
 *   - the reply command carries { requestId, resolvedPath, dirs } or
 *     { requestId, error };
 *   - `onSelect(path)` / `onClose()` are owner decisions.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useHostMessage } from "../utils/useHostMessage";
import "../styles/DesktopApp.css";

/** Root: POSIX / or a Windows drive root like C:\ or C:/. */
const isRootPath = (p: string): boolean => {
  const norm = p.replace(/[\\/]+$/, "");
  return norm === "" || /^[A-Za-z]:$/.test(norm);
};

/** Join a path with a child name, keeping the parent\u2019s separator style. */
export const joinPath = (base: string, child: string): string => {
  const trimmed = base.replace(/[\\/]+$/, "");
  const sep =
    /^[A-Za-z]:/.test(base) && base.includes("\\") && !base.includes("/")
      ? "\\"
      : "/";
  return trimmed + sep + child;
};

/** Parent of an absolute path; a root has no parent. */
export const parentOf = (p: string): string => {
  if (isRootPath(p)) return p;
  const norm = p.replace(/[\\/]+$/, "");
  const cut = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  if (cut <= 0) return "/";
  const parent = norm.slice(0, cut);
  // A Windows drive root keeps its separator: "C:" is not a path.
  return /^[A-Za-z]:$/.test(parent) ? norm.slice(0, cut + 1) : parent;
};

/** Breadcrumb segments of `path`, each carrying the path it navigates to. */
const crumbsOf = (path: string): { label: string; target: string }[] => {
  const drive = /^([A-Za-z]:)/.exec(path);
  const sep = drive && path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const body = drive ? path.slice(2) : path;
  const segments = body.split(/[\\/]/).filter(Boolean);
  if (!drive) {
    const out = [{ label: "/", target: "/" }];
    let acc = "";
    for (const seg of segments) {
      acc += "/" + seg;
      out.push({ label: seg, target: acc });
    }
    return out;
  }
  const root = drive[1] + sep;
  const out = [{ label: root, target: root }];
  let acc = root;
  for (const seg of segments) {
    acc = acc.endsWith(sep) ? acc + seg : acc + sep + seg;
    out.push({ label: seg, target: acc });
  }
  return out;
};

/** Absolute path input: /…, ~…, or Windows C:\… / C:/… */
const isAbsolutePathInput = (p: string): boolean =>
  p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:[\\/]/.test(p);

export interface DirectoryBrowserProps {
  replyCommand: string;
  /** Request the subdirectories of `path`; returns this request\u2019s id. */
  onRequestList: (path: string) => string;
  onSelect: (path: string) => void;
  onClose: () => void;
  showBack?: boolean;
  initialPath?: string;
  onResolved?: (path: string) => void;
}

export const DirectoryBrowser: React.FC<DirectoryBrowserProps> = ({
  replyCommand,
  onRequestList,
  onSelect,
  onClose,
  showBack = false,
  initialPath = "~",
  onResolved,
}) => {
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [filterKeyword, setFilterKeyword] = useState("");
  const [dirs, setDirs] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const selectedItemRef = useRef<HTMLDivElement>(null);
  const requestIdRef = useRef<string>("");

  const requestList = useCallback(
    (path: string) => {
      const requestId = onRequestList(path);
      requestIdRef.current = requestId;
      setCurrentPath(path);
      setLoading(true);
      setError(null);
      setFilterKeyword("");
      setSelectedIndex(-1);
    },
    [onRequestList],
  );

  useHostMessage((message) => {
    if (message.command !== replyCommand) return;
    if (String(message.requestId) !== String(requestIdRef.current)) return;
    setLoading(false);
    if (message.error) {
      setError(String(message.error));
      return;
    }
    setCurrentPath(message.resolvedPath);
    setDirs(message.dirs ?? []);
    onResolved?.(message.resolvedPath);
  });

  useEffect(() => {
    requestAnimationFrame(() => filterInputRef.current?.focus());
  }, []);

  const bootstrappedRef = useRef(false);
  if (!bootstrappedRef.current) {
    bootstrappedRef.current = true;
    requestIdRef.current = onRequestList(initialPath);
    setLoading(true);
  }

  useEffect(() => {
    const el = selectedItemRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIndex]);

  const crumbs = crumbsOf(currentPath);
  const keyword = filterKeyword.trim().toLowerCase();
  const filteredDirs = keyword
    ? dirs.filter((d) => d.toLowerCase().includes(keyword))
    : dirs;

  const highlightName = (name: string): React.ReactNode => {
    if (!keyword) return name;
    const lower = name.toLowerCase();
    const parts: React.ReactNode[] = [];
    let pos = 0;
    let key = 0;
    let idx = lower.indexOf(keyword, pos);
    while (idx >= 0) {
      if (idx > pos) parts.push(name.slice(pos, idx));
      parts.push(
        <mark key={key++} className="desktop-remote-browser-mark">
          {name.slice(idx, idx + keyword.length)}
        </mark>,
      );
      pos = idx + keyword.length;
      idx = lower.indexOf(keyword, pos);
    }
    if (pos < name.length) parts.push(name.slice(pos));
    return parts;
  };

  const handleFilterChange = (value: string) => {
    setFilterKeyword(value);
    const next = value.trim().toLowerCase();
    const matches = next
      ? dirs.filter((d) => d.toLowerCase().includes(next))
      : dirs;
    setSelectedIndex(matches.length > 0 ? 0 : -1);
  };

  const submitFilterInput = useCallback(() => {
    const p = filterKeyword.trim();
    if (!p || !isAbsolutePathInput(p)) return;
    onSelect(p);
  }, [filterKeyword, onSelect]);

  const selectCurrent = useCallback(() => {
    if (!currentPath || loading || error) return;
    onSelect(currentPath);
  }, [currentPath, loading, error, onSelect]);

  return (
    <div
      className="desktop-remote-browser"
      data-testid="desktop-remote-browser"
    >
      <div
        className="desktop-remote-browser-crumbs"
        data-testid="desktop-remote-browser-crumbs"
      >
        {crumbs.map(({ label, target }, i) => (
          <span
            key={label + "-" + i}
            className={
              "desktop-remote-browser-crumb" +
              (i === crumbs.length - 1 ? " active" : "")
            }
            tabIndex={0}
            onClick={() => requestList(target)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                requestList(target);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          >
            {label}
          </span>
        ))}
      </div>
      {loading ? (
        <div className="desktop-remote-browser-status">Loading…</div>
      ) : error ? (
        <div
          className="desktop-remote-browser-status desktop-remote-browser-error"
          data-testid="desktop-remote-browser-error"
        >
          <span>{error}</span>
          <button
            className="desktop-remote-browser-retry"
            onClick={() => requestList(currentPath)}
            data-testid="desktop-remote-browser-retry"
          >
            Retry
          </button>
        </div>
      ) : (
        <div className="desktop-remote-browser-list" role="listbox">
          {!isRootPath(currentPath) && (
            <div
              className="desktop-remote-browser-item"
              role="option"
              onClick={() => requestList(parentOf(currentPath))}
              data-testid="desktop-remote-browser-parent"
            >
              <span className="codicon codicon-arrow-up"></span>
              <span>…</span>
            </div>
          )}
          {filteredDirs.length === 0 ? (
            <div
              className="desktop-remote-browser-status"
              data-testid="desktop-remote-browser-empty"
            >
              {keyword ? "No matching directories" : "No subdirectories"}
            </div>
          ) : (
            filteredDirs.map((d, i) => (
              <div
                key={d}
                ref={i === selectedIndex ? selectedItemRef : undefined}
                className={
                  "desktop-remote-browser-item" +
                  (i === selectedIndex ? " selected" : "")
                }
                role="option"
                aria-selected={i === selectedIndex}
                onClick={() => requestList(joinPath(currentPath, d))}
                title={d}
                data-testid="desktop-remote-browser-item"
              >
                <span className="codicon codicon-folder"></span>
                <span className="desktop-remote-browser-item-name">
                  {highlightName(d)}
                </span>
              </div>
            ))
          )}
        </div>
      )}
      <div className="desktop-remote-browser-footer">
        <input
          ref={filterInputRef}
          className="desktop-remote-browser-input"
          placeholder="Filter directories, or type a full path and press Enter"
          value={filterKeyword}
          onChange={(e) => handleFilterChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelectedIndex((i) =>
                i >= filteredDirs.length - 1 ? i : i + 1,
              );
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelectedIndex((i) => (i <= 0 ? -1 : i - 1));
            } else if (e.key === "Enter") {
              if (selectedIndex >= 0 && filteredDirs[selectedIndex]) {
                requestList(joinPath(currentPath, filteredDirs[selectedIndex]));
              } else {
                submitFilterInput();
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
          data-testid="desktop-remote-browser-input"
        />
        <button
          className="desktop-remote-browser-select"
          onClick={selectCurrent}
          disabled={!currentPath || loading || !!error}
          data-testid="desktop-remote-browser-select"
        >
          Select this directory
        </button>
        {showBack && (
          <button
            className="desktop-remote-browser-back"
            onClick={onClose}
            data-testid="desktop-remote-browser-back"
          >
            Back
          </button>
        )}
      </div>
    </div>
  );
};

export default DirectoryBrowser;