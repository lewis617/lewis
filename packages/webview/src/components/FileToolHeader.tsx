import React from "react";
import type { ToolBlock } from "../types";
import { getToolStatusColor } from "../utils/statusColors";

interface FileToolHeaderProps {
  toolBlock: ToolBlock;
  filePath: string;
  /**
   * 点路径时的动作：桌面端在文件面板里打开该文件（`openFile`）。省略时 ——
   * 路径退化为纯文本：no role, no tab stop, no handler, 于是没有任何东西看起来
   * 能点却点不动。
   */
  onOpenFile?: () => void;
}

export const FileToolHeader: React.FC<FileToolHeaderProps> = ({
  toolBlock,
  filePath,
  onOpenFile,
}) => {
  return (
    <div className="write-tool-header">
      <span
        className="tool-status-dot"
        style={{ color: getToolStatusColor(toolBlock) }}
      >
        ●
      </span>
      <span className="write-tool-label">{toolBlock.name || "Tool"}</span>
      {filePath &&
        (onOpenFile ? (
          <span
            className="write-tool-path"
            role="button"
            tabIndex={0}
            onClick={onOpenFile}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpenFile();
              }
            }}
          >
            {filePath}
          </span>
        ) : (
          <span className="write-tool-path write-tool-path--plain">
            {filePath}
          </span>
        ))}
    </div>
  );
};
