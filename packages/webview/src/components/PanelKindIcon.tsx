import React from "react";
import type { DesktopPanelKind } from "../types";

const KIND_ICON: Record<DesktopPanelKind, string> = {
  preview: "globe",
  plan: "note",
  diff: "diff",
  terminal: "terminal",
  file: "file",
  tasks: "tasklist",
};

export interface PanelKindIconProps {
  kind: DesktopPanelKind;
  /** Rendered box size in px. */
  size?: number;
  className?: string;
}

/** Panel kind icons, colored via currentColor like the old SVG paths. */
export const PanelKindIcon: React.FC<PanelKindIconProps> = ({
  kind,
  size = 16,
  className,
}) => (
  <i
    className={`codicon codicon-${KIND_ICON[kind]}${
      className ? ` ${className}` : ""
    }`}
    aria-hidden="true"
    style={{ display: "flex", alignItems: "center", justifyContent: "center", width: size, height: size, fontSize: size, lineHeight: 1, flexShrink: 0 }}
  />
);
