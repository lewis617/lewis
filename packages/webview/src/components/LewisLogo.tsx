/**
 * LewisLogo - The Lewis brand wordmark. A clean sans-serif "Lewis" wordmark
 * rendered as SVG text so it follows the current text color (theme-adaptive).
 */
import React from "react";

export const LewisLogo: React.FC<{ height?: number }> = ({
  height = 14,
}) => (
  <svg
    width={(height * 72) / 24}
    height={height}
    viewBox="0 0 72 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    style={{ display: "block" }}
    role="img"
    aria-label="Lewis"
  >
    <text
      x="0"
      y="19"
      fill="currentColor"
      fontFamily={'"Inter", "Helvetica Neue", Helvetica, Arial, sans-serif'}
      fontSize="21"
      fontWeight="700"
      letterSpacing="-0.3"
    >
      Lewis
    </text>
  </svg>
);

export default LewisLogo;
