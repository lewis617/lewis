import React from "react";

/** Disclosure chevron: expanded points down, collapsed points right. */
export const ChevronIcon: React.FC<{
  expanded: boolean;
  /** Box size in px (default 16). */
  size?: number;
  className?: string;
}> = ({ expanded, size = 16, className }) => (
  <i
    className={`codicon ${
      expanded ? "codicon-chevron-down" : "codicon-chevron-right"
    }${className ? ` ${className}` : ""}`}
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
