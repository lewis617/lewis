/**
 * LoadingLogo - the Lewis wordmark with a light-sweep animation shown while
 * the initial state is loading.
 *
 * The mark is the plain "Lewis" wordmark (LewisLogo), not the app icon's
 * manga silhouette: a single line of text sweeps cleanly, while the traced
 * figure just turns into noise at this size. The sweep overlay is a second
 * copy painted with clip-path + brightness(3) + screen blend.
 *
 * Optionally carries one line of progress text under the mark: the host
 * reports what startup is doing right now so a slow start does not read as
 * a frozen window.
 */

import React, { useEffect, useState } from "react";
import { LewisLogo } from "./LewisLogo";
import "../styles/LoadingLogo.css";

/** Delay before the first startup stage text appears, so fast starts stay quiet. */
export const STAGE_REVEAL_DELAY_MS = 300;

/** Wordmark height in px — same as the welcome view's wordmark, so the
 *  loading state and the welcome screen share one wordmark size. */
export const LOADING_WORDMARK_HEIGHT = 24;

/**
 * One line of progress text with a 300ms reveal threshold.
 *
 * Once shown, later stages replace the text immediately without restarting
 * the delay; null clears it right away so the text disappears with the
 * loading state.
 */
const LoadingStageText: React.FC<{ text?: string | null }> = ({ text }) => {
  const [shown, setShown] = useState<string | null>(null);

  const nextText = text ? text : null;
  const [syncedText, setSyncedText] = useState<string | null>(nextText);
  if (nextText !== syncedText) {
    setSyncedText(nextText);
    if (nextText === null) setShown(null);
    else if (shown !== null) setShown(nextText);
  }

  useEffect(() => {
    if (!text) return;
    const timer = setTimeout(() => setShown(text), STAGE_REVEAL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);

  if (!shown) return null;
  return (
    <div className="loading-stage" data-testid="loading-stage" title={shown}>
      {shown}
    </div>
  );
};

const LoadingLogo: React.FC<{ stage?: string | null }> = ({ stage }) => (
  <div className="loading-logo-container">
    <div className="loading-logo">
      <div className="loading-logo-base">
        <LewisLogo height={LOADING_WORDMARK_HEIGHT} />
      </div>
      <div className="loading-logo-light" aria-hidden="true">
        <LewisLogo height={LOADING_WORDMARK_HEIGHT} />
      </div>
    </div>
    <LoadingStageText text={stage} />
  </div>
);

export default LoadingLogo;
