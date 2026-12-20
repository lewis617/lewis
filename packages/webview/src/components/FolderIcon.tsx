import React from "react";

/** Folder icon used in workdir menus and file trees (codicon folder glyphs). */
export const FolderIcon: React.FC<{
  /** Expanded state; defaults to closed folder. */
  expanded?: boolean;
  /** Box size in px (default 16, matching the historical codicon box). */
  size?: number;
  className?: string;
}> = ({ expanded = false, size = 16, className }) => (
  <i
    className={`codicon ${expanded ? "codicon-folder-opened" : "codicon-folder"}${
      className ? ` ${className}` : ""
    }`}
    aria-hidden="true"
    style={{
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      width: size,
      height: size,
      fontSize: size,
      lineHeight: 1,
      flexShrink: 0,
    }}
  />
);
