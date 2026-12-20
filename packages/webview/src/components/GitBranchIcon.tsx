import React from "react";

/** Branch icon shared by the base-branch trigger and branch list. */
export const GitBranchIcon: React.FC<{ className?: string }> = ({
  className,
}) => (
  <i
    className={`codicon codicon-git-branch${className ? ` ${className}` : ""}`}
    aria-hidden="true"
    style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, fontSize: 16, lineHeight: 1, flexShrink: 0 }}
  />
);

export default GitBranchIcon;
