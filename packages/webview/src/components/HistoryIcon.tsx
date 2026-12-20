import React from "react";

/** History prompt icon (clock with counter-clockwise arrow). */
export const HistoryIcon: React.FC<{ className?: string }> = ({
  className,
}) => (
  <i
    className={`codicon codicon-history${className ? ` ${className}` : ""}`}
    aria-hidden="true"
    style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, fontSize: 16, lineHeight: 1, flexShrink: 0 }}
  />
);
