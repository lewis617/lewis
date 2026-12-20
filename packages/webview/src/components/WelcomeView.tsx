/**
 * WelcomeView - Brand mark for the empty / new-conversation state.
 *
 * Shown in place of MessageList when there are no messages yet. The desktop
 * layout centers this wordmark together with the input card
 * (`.chat-container--welcome`).
 */

import React from "react";
import { LewisLogo } from "./LewisLogo";

export interface WelcomeViewProps {
  /** Kept for host-agnostic callers; the desktop port always renders the wordmark. */
  isDesktop?: boolean;
  /** Optional subtitle line rendered under the wordmark. */
  subtitle?: string;
}

const WelcomeView: React.FC<WelcomeViewProps> = ({ subtitle }) => {
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: "100%",
        height: "100%",
        minWidth: 0,
        minHeight: 0,
        overflow: "auto",
      }}
    >
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: "24px",
          width: "100%",
          maxWidth: "400px",
          boxSizing: "border-box",
          minWidth: 0,
          padding: "0 16px",
        }}
      >
        {/* Brand mark */}
        <div data-testid="welcome-wordmark">
          <LewisLogo height={24} />
        </div>
        {subtitle && (
          <div
            data-testid="welcome-subtitle"
            style={{
              fontSize: "13px",
              fontFamily:
                '"PingFang SC", var(--vscode-font-family, sans-serif)',
              fontWeight: 600,
              color: "var(--vscode-foreground, white)",
              lineHeight: "18px",
            }}
          >
            {subtitle}
          </div>
        )}
      </div>
    </div>
  );
};

export default WelcomeView;
