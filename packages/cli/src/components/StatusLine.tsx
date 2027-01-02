import React from "react";
import { Box, Text } from "ink";

export interface StatusLineProps {
  permissionMode: string;
}

export const StatusLine: React.FC<StatusLineProps> = ({ permissionMode }) => {
  return (
    <Box>
      <Text color="gray">
        Mode:{" "}
        <Text
          color={
            permissionMode === "plan"
              ? "yellow"
              : permissionMode === "bypassPermissions"
                ? "red"
                : "cyan"
          }
          bold={permissionMode === "bypassPermissions"}
        >
          {permissionMode}
        </Text>{" "}
        (Shift+Tab to cycle)
      </Text>
    </Box>
  );
};
