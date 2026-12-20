import React, { useState, useRef, useCallback } from "react";
import { useRovingMenu } from "../utils/useRovingMenu";
import { useTruncation } from "../utils/useTruncation";
import { useClickOutside } from "../utils/useClickOutside";
import { isDesktopHost } from "../utils/platform";
import { Tooltip } from "./Tooltip";
import { splitWorkdir } from "../utils/workdirPath";
import { ContextDirectoryIcon, PermCaretIcon, CloseIcon } from "./HeaderIcons";
import { FolderIcon } from "./FolderIcon";
import { DirectoryBrowser } from "./DirectoryBrowser";
import "../styles/DesktopApp.css";

/**
 * 新会话未指定目录时的常驻引导气泡内容（从 Lewis 高码应用唤起 IDE 后，
 * 用户不知道要先指定文件夹才能提问——气泡指向选择器把这一步讲清楚）。
 *
 * 只在**没有目录**时出现：已有目录（宿主自动带出的最近目录、或用户自己选的）
 * 一律不再多一次确认，见 ChatApp 的 guide 传参。
 */
export interface DesktopWorkdirGuide {
  /** 气泡主句。 */
  text: string;
  /** 选目录按钮的文案，默认「选择文件夹」。 */
  actionLabel?: string;
  /** 点「×」关闭：本会话内不再出现（选择器本身仍可用）。 */
  onDismiss: () => void;
}

export interface DesktopWorkdirSelectorProps {
  workdir?: string;
  recentWorkdirs: string[];
  /** Current host; scopes the recents lookup (defaults to local). */
  host?: string;
  onSelectWorkdir: () => void;
  /** Remote-only: select a workdir by absolute path on `host`. */
  onSelectRemotePath?: (path: string, host: string) => void;
  /** Remote-only: request the subdirectory list of `path`. */
  onListRemoteDir?: (path: string, host: string, requestId: string) => void;
  /** `host` scopes the recents lookup to a specific host (defaults to the current one). */
  onSelectRecentWorkdir: (path: string, host?: string) => void;
  onRemoveRecentWorkdir: (path: string, host?: string) => void;
  /**
   * 常驻引导气泡：不传即不渲染。仅在「桌面端 + 新会话 + 尚未选目录」时由 ChatApp
   * 传入——选到目录后 effectiveWorkdir 非空，气泡自动收回（无需额外清理）。
   */
  guide?: DesktopWorkdirGuide;
}

/**
 * Workdir dropdown shown at the top-left of the message input (desktop host,
 * new-session state only). Same pattern as the permission-mode dropdown in
 * MessageInput: a relative container holds the trigger + an absolutely
 * positioned menu. The menu expands UPWARD (bottom:100%) because the input
 * sits at the bottom of the viewport. Clicking outside closes it.
 *
 * On a local host 浏览… opens the system directory picker through
 * `onSelectWorkdir`; on a remote host it opens the shared DirectoryBrowser
 * panel, whose listings travel over the host daemon RPC.
 */
export const DesktopWorkdirSelector: React.FC<DesktopWorkdirSelectorProps> = ({
  workdir,
  recentWorkdirs,
  host,
  onSelectWorkdir,
  onSelectRemotePath,
  onListRemoteDir,
  onSelectRecentWorkdir,
  onRemoveRecentWorkdir,
  guide,
}) => {
  const [browsing, setBrowsing] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  /** 菜单外框：气泡的水平锚点，避免压在菜单右内衬上（分支菜单同款口径）。 */
  const menuBoxRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const lastPathRef = useRef("~");
  // Directory listing request ids live here: the component owns the host
  // channel and survives panel close/reopen, so stale replies cannot collide.
  const requestIdRef = useRef(0);
  const isRemote = host !== undefined && host !== "local";
  // Some mount paths render before the recents list arrives (undefined), so
  // default here rather than only inside the menu JSX.
  const recents = recentWorkdirs ?? [];

  // The recents menu runs the shared roving-tabindex keyboard model (Arrow
  // keys move the focused item). Item order: 最近打开 entries, then 浏览….
  // Activation closes explicitly per branch, so closeOnActivate stays off.
  const {
    open: menuOpen,
    openMenu,
    closeMenu,
    closeReturningFocus,
    getItemProps,
  } = useRovingMenu(menuRef, {
    itemSelector: ".desktop-workdir-menu-item",
    itemCount: recents.length + 1,
    triggerRef,
    closeOnActivate: false,
    onActivate: (i) => {
      if (i < recents.length) {
        handleSelectRecent(recents[i]);
      } else if (isRemote) {
        openBrowser();
      } else {
        handleBrowse();
      }
    },
  });

  // 目录名 / 父路径被省略时补自绘气泡（设计师 2026-11-18 第三轮：菜单定宽 260 后
  // 「把省略没有气泡提示的问题都补上」）。两行各自量：名称与父路径的省略互不相关，
  // 任一行被省略就给整条路径出气泡。只在桌面端挂。
  const desktopHost = isDesktopHost();
  const { register: registerTruncation, truncated } = useTruncation(
    menuOpen && desktopHost,
    recents.join("\n"),
  );
  const nameKey = (dir: string) => `${dir}\u0000name`;
  const parentKey = (dir: string) => `${dir}\u0000parent`;

  useClickOutside({
    refs: [menuRef],
    enabled: browsing,
    onClickOutside: () => setBrowsing(false),
  });

  const dirName = workdir
    ? workdir.split(/[\\/]/).filter(Boolean).pop() || workdir
    : isRemote
      ? "选择远程目录…"
      : "选择工作目录…";

  const handleBrowse = useCallback(() => {
    closeMenu();
    onSelectWorkdir();
    closeReturningFocus();
  }, [onSelectWorkdir, closeMenu, closeReturningFocus]);

  const openBrowser = useCallback(() => {
    closeMenu();
    setBrowsing(true);
  }, [closeMenu]);

  const handleSelectRecent = useCallback(
    (path: string) => {
      onSelectRecentWorkdir(path, host);
      closeReturningFocus();
    },
    [host, onSelectRecentWorkdir, closeReturningFocus],
  );

  const handleRemoveRecent = useCallback(
    (e: React.MouseEvent, path: string) => {
      e.stopPropagation();
      onRemoveRecentWorkdir(path, host);
    },
    [host, onRemoveRecentWorkdir],
  );

  return (
    <div className="desktop-workdir-container" ref={menuRef}>
      <div
        className={`desktop-workdir-trigger${guide ? " desktop-workdir-trigger--guide" : ""}`}
        ref={triggerRef}
        onClick={() => {
          if (menuOpen) closeReturningFocus();
          else openMenu();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openMenu();
          } else if (e.key === "Escape" && menuOpen) {
            e.preventDefault();
            closeReturningFocus();
          }
        }}
        title={workdir ?? (isRemote ? "选择远程目录…" : "选择工作目录…")}
        data-testid="desktop-workdir"
        aria-expanded={menuOpen}
        aria-haspopup="listbox"
        role="button"
        tabIndex={0}
      >
        <ContextDirectoryIcon className="desktop-workdir-icon" />
        <span className="desktop-workdir-name">{dirName}</span>
        <PermCaretIcon className="desktop-workdir-caret" />
      </div>
      {guide && (
        <div
          className="desktop-workdir-guide"
          role="note"
          data-testid="desktop-workdir-guide"
        >
          <div className="desktop-workdir-guide-row">
            <span className="desktop-workdir-guide-text">{guide.text}</span>
            <button
              className="desktop-workdir-guide-close"
              title="我知道了"
              aria-label="关闭引导"
              onClick={guide.onDismiss}
              data-testid="desktop-workdir-guide-close"
            >
              <CloseIcon className="desktop-workdir-guide-close-icon" />
            </button>
          </div>
          <div className="desktop-workdir-guide-actions">
            <button
              className="desktop-workdir-guide-action"
              onClick={() => {
                if (isRemote) openBrowser();
                else handleBrowse();
              }}
              data-testid="desktop-workdir-guide-action"
            >
              {guide.actionLabel ?? "选择文件夹"}
            </button>
          </div>
          <span className="desktop-workdir-guide-arrow" aria-hidden="true" />
        </div>
      )}
      {menuOpen && !browsing && (
        <div
          className="desktop-workdir-menu"
          role="listbox"
          ref={menuBoxRef}
          data-testid="desktop-workdir-menu"
        >
          {recents.length > 0 && (
            <div className="desktop-workdir-menu-label">最近打开</div>
          )}
          {recents.map((dir, i) => {
            // Two-line entry: basename on top, parent path
            // below in de-emphasized text (keeps long paths readable and
            // disambiguates same-named folders).
            const { name: base, parent } = splitWorkdir(dir);
            // Nested remove button owns its own keys — the row's roving key
            // handling must ignore events bubbling up from it.
            const itemProps = getItemProps(i);
            const pathLabel = (
              <span className="desktop-workdir-menu-path">
                <span
                  className="desktop-workdir-menu-name"
                  ref={registerTruncation(nameKey(dir))}
                >
                  {base}
                </span>
                {parent && (
                  <span
                    className="desktop-workdir-menu-parent"
                    ref={registerTruncation(parentKey(dir))}
                  >
                    {parent}
                  </span>
                )}
              </span>
            );
            const showTip =
              truncated.includes(nameKey(dir)) ||
              truncated.includes(parentKey(dir));
            return (
              <div
                key={dir}
                className="desktop-workdir-menu-item"
                role="option"
                {...itemProps}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  itemProps.onKeyDown(e);
                }}
                title={desktopHost ? undefined : dir}
                data-testid="desktop-workdir-recent-item"
              >
                <FolderIcon />
                {showTip ? (
                  <Tooltip
                    text={dir}
                    position="right"
                    rightEdgeRef={menuBoxRef}
                    className="desktop-row-name-tip"
                    /* 目录路径没有空格：单行气泡会在 250px 处再截一次，开 multiline
                       按 360 折行（overflow-wrap: anywhere 才断得开长串）。 */
                    multiline
                  >
                    {pathLabel}
                  </Tooltip>
                ) : (
                  pathLabel
                )}
                <button
                  className="desktop-workdir-menu-remove"
                  title="从列表移除"
                  onClick={(e) => handleRemoveRecent(e, dir)}
                  data-testid="desktop-workdir-recent-remove"
                >
                  <CloseIcon className="desktop-workdir-menu-remove-icon" />
                </button>
              </div>
            );
          })}
          {recents.length > 0 && (
            <div className="desktop-workdir-menu-separator" />
          )}
          <div
            className="desktop-workdir-menu-item"
            role="option"
            {...getItemProps(recents.length)}
            data-testid="desktop-workdir-browse"
          >
            <FolderIcon expanded />
            <span>浏览…</span>
          </div>
        </div>
      )}
      {browsing && onListRemoteDir && (
        <DirectoryBrowser
          replyCommand="desktopRemoteDirList"
          onRequestList={(path) => {
            const requestId = String(++requestIdRef.current);
            onListRemoteDir(path, host as string, requestId);
            return requestId;
          }}
          initialPath={lastPathRef.current || "~"}
          onResolved={(p) => {
            lastPathRef.current = p;
          }}
          onSelect={(p) => {
            setBrowsing(false);
            onSelectRemotePath?.(p, host as string);
          }}
          onClose={() => {
            setBrowsing(false);
            triggerRef.current?.focus();
          }}
        />
      )}
    </div>
  );
};

export default DesktopWorkdirSelector;
