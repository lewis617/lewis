import React from "react";

/** File-pane toolbar and markdown toggle icons (codicon wrappers). */
interface IconProps {
  className?: string;
}

const iconClass = (name: string, className = "preview-pane-icon") =>
  `codicon codicon-${name}${className ? ` ${className}` : ""}`;

export const TreeToggleIcon: React.FC<IconProps> = ({ className }) => (
  <i className={iconClass("list-tree", className)} aria-hidden="true" />
);

export const RevealInTreeIcon: React.FC<IconProps> = ({ className }) => (
  <i className={iconClass("list-selection", className)} aria-hidden="true" />
);

export const CommentIcon: React.FC<IconProps> = ({ className }) => (
  <i className={iconClass("comment", className)} aria-hidden="true" />
);

export const CopyPathIcon: React.FC<IconProps> = ({ className }) => (
  <i className={iconClass("copy", className)} aria-hidden="true" />
);

export const CopyContentIcon: React.FC<IconProps> = ({ className }) => (
  <i className={iconClass("clippy", className)} aria-hidden="true" />
);

export const CodeIcon: React.FC<IconProps> = ({ className }) => (
  <i className={iconClass("code", className)} aria-hidden="true" />
);

export const EyeIcon: React.FC<IconProps> = ({ className }) => (
  <i className={iconClass("eye", className)} aria-hidden="true" />
);
