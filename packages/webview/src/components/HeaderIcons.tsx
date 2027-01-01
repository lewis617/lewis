import React from "react";

/**
 * Codicon-backed header and toolbar icons. Every export keeps the historical
 * component name, props and default className so call sites and CSS stay stable.
 */
interface IconProps {
  className?: string;
}

const iconClass = (name: string, className?: string) =>
  `codicon codicon-${name}${className ? ` ${className}` : ""}`;

export const NewSessionIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("comment-add", className)} aria-hidden="true" />
);

export const HistoryIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("history", className)} aria-hidden="true" />
);

export const ExternalLinkIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("link-external", className)} aria-hidden="true" />
);

export const OpenPreviewArrowIcon: React.FC<IconProps> = ({
  className = "write-preview-open-icon",
}) => (
  <i className={iconClass("open-preview", className)} aria-hidden="true" />
);

export const CloseIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("close", className)} aria-hidden="true" />
);

export const MoreIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("ellipsis", className)} aria-hidden="true" />
);

export const PlusIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("add", className)} aria-hidden="true" />
);

export const PlusAddIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("add", className)} aria-hidden="true" />
);

export const SlashBoxIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("terminal", className)} aria-hidden="true" />
);

export const SendArrowIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("arrow-up", className)} aria-hidden="true" />
);

export const ScrollToBottomArrowIcon: React.FC<IconProps> = ({
  className = "jump-to-bottom-icon",
}) => (
  <i className={iconClass("arrow-down", className)} aria-hidden="true" />
);

export const ModelBrainIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("sparkle", className)} aria-hidden="true" />
);

export const PermCaretIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("chevron-down", className)} aria-hidden="true" />
);

export const ContextLocalIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("device-desktop", className)} aria-hidden="true" />
);

export const ContextDirectoryIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("folder", className)} aria-hidden="true" />
);

export const SshHostIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("server", className)} aria-hidden="true" />
);

export const WslHostIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("terminal-linux", className)} aria-hidden="true" />
);

export const QueueChevronIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("chevron-right", className)} aria-hidden="true" />
);

export const QueueEditIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("edit", className)} aria-hidden="true" />
);

export const QueueSendIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("arrow-up", className)} aria-hidden="true" />
);

export const PermModeAskIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("shield", className)} aria-hidden="true" />
);

export const PermModeAcceptIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("check-all", className)} aria-hidden="true" />
);

export const PermModeBypassIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("warning", className)} aria-hidden="true" />
);

export const PermModePlanIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("checklist", className)} aria-hidden="true" />
);

export const QueueTrashIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("trash", className)} aria-hidden="true" />
);

export const SplitIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("split-horizontal", className)} aria-hidden="true" />
);

export const PanelCollapseIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("layout-panel-off", className)} aria-hidden="true" />
);

export const PanelExpandIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("layout-panel-right", className)} aria-hidden="true" />
);

export const ApiInfoIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("info", className)} aria-hidden="true" />
);

export const ConversationCloseIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("close", className)} aria-hidden="true" />
);

export const CollapseIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("layout-sidebar-left-off", className)} aria-hidden="true" />
);

export const SidebarExpandIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("layout-sidebar-left", className)} aria-hidden="true" />
);

export const InspectorCursorIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("cursor", className)} aria-hidden="true" />
);

export const CodeIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("code", className)} aria-hidden="true" />
);

export const EyeIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("eye", className)} aria-hidden="true" />
);

export const SearchIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("search", className)} aria-hidden="true" />
);

export const RefreshIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("refresh", className)} aria-hidden="true" />
);

export const ArrowLeftIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("arrow-left", className)} aria-hidden="true" />
);

export const ArrowRightIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("arrow-right", className)} aria-hidden="true" />
);

/** 预览面板「在浏览器中打开」：地球。原来的 `browser` 是一个方框轮廓，跟同排
 *  「服务」的 `server-process`（方框 + 齿轮）撞脸，换圆形轮廓拉开区分。 */
export const OpenBrowserIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("globe", className)} aria-hidden="true" />
);

export const DevServersIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("server-process", className)} aria-hidden="true" />
);

export const MaximizeIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("screen-full", className)} aria-hidden="true" />
);

export const UnmaximizeIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("screen-normal", className)} aria-hidden="true" />
);

export const SettingsGlobalIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("settings", className)} aria-hidden="true" />
);

/** 「桌面端设置」导航项（2026-12-31 从全局设置拆出）：显示器。 */
export const SettingsDesktopIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("device-desktop", className)} aria-hidden="true" />
);

export const SettingsPersonalizationIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("sparkle", className)} aria-hidden="true" />
);

export const SettingsProjectIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("root-folder", className)} aria-hidden="true" />
);

export const SettingsSkillsIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("keyboard", className)} aria-hidden="true" />
);

export const SettingsSubagentsIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("robot", className)} aria-hidden="true" />
);

export const SettingsHooksIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("git-compare", className)} aria-hidden="true" />
);

export const SettingsMcpIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("mcp", className)} aria-hidden="true" />
);

export const SettingsPluginsIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("extensions", className)} aria-hidden="true" />
);

export const SettingsBackIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("arrow-left", className)} aria-hidden="true" />
);

export const SettingsGearIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("gear", className)} aria-hidden="true" />
);

export const MoreMenuSettingsIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("gear", className)} aria-hidden="true" />
);

export const MoreMenuHelpDocsIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("question", className)} aria-hidden="true" />
);

export const MoreMenuExternalLinkIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("link-external", className)} aria-hidden="true" />
);

export const ClockIcon: React.FC<IconProps> = ({
  className = "header-icon",
}) => (
  <i className={iconClass("clock", className)} aria-hidden="true" />
);

/**
 * Spin ring used by sidebar/session status slots. `size` is the glyph em, like
 * every other codicon wrapper here, so the default 16 draws the ring 12px across
 * (codicon `loading` inks 12/16 em) — the same size as the `history`/`clock`
 * glyphs it sits next to. Centering inside the 24px status slot is the slot's job
 * (flex center), not the box's: the old default of 24 passed straight through as
 * em and drew an 18px ring, 1.3x the SVG it replaced (13.8px on the old 24 box).
 * Color follows the consumer (theme overrides --loading-ring-head).
 */
export const LoadingRingIcon: React.FC<{
  size?: number;
  /** Pass null for decorative use (container already describes the state). */
  ariaLabel?: string | null;
  className?: string;
}> = ({ size = 16, ariaLabel = "正在运行", className = "loading-ring" }) => (
  <i
    className={iconClass("loading", `codicon-modifier-spin${className ? ` ${className}` : ""}`)}
    role={ariaLabel ? "img" : undefined}
    aria-label={ariaLabel ?? undefined}
    aria-hidden={ariaLabel ? undefined : true}
    style={{
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      width: size,
      height: size,
      fontSize: size,
      lineHeight: 1,
      color: "var(--loading-ring-head, var(--lewis-icon-foreground))",
    }}
  />
);

/**
 * Status dot (amber waiting / blue background / green unread). The codicon
 * glyph is half an em wide, so fontSize = 2/3 size reproduces the old
 * one-third-of-the-box dot geometry.
 */
export const StatusDotIcon: React.FC<{
  color: string;
  label: string;
  size?: number;
}> = ({ color, label, size = 24 }) => (
  <i
    className="codicon codicon-circle-filled"
    role="img"
    aria-label={label}
    style={{
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      width: size,
      height: size,
      fontSize: (size * 2) / 3,
      lineHeight: 1,
      color,
    }}
  />
);

export const SettingsAddIcon: React.FC<IconProps> = ({ className }) => (
  <i className={iconClass("add", className)} aria-hidden="true" />
);
