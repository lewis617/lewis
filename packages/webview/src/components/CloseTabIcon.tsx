import React from "react";

/** Tab close glyph (currentColor follows the surrounding button). */
export const CloseTabIcon: React.FC<{ className?: string }> = ({
  className,
}) => (
  <i
    className={`codicon codicon-close${className ? ` ${className}` : ""}`}
    aria-hidden="true"
    style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, fontSize: 16, lineHeight: 1, flexShrink: 0 }}
  />
);
