import React, { useEffect, useRef } from "react";
import type { RefObject } from "react";
import { useRovingMenu } from "../utils/useRovingMenu";
import { useClickOutside } from "../utils/useClickOutside";
import {
  MoreMenuExternalLinkIcon,
  MoreMenuHelpDocsIcon,
  MoreMenuSettingsIcon,
} from "./HeaderIcons";
import "../styles/MoreMenu.css";

/** One roving item: what it says, what it does, how it is dressed. */
interface MoreMenuEntry {
  id: string;
  run: () => void;
  content: React.ReactNode;
  className?: string;
}

interface MoreMenuProps {
  onOpenSettings: () => void;
  onOpenHelpDocs: () => void;
  onClose: () => void;
  /**
   * Trigger button (更多 in the header); Escape and item activation return
   * focus here.
   */
  triggerRef?: RefObject<HTMLElement | null>;
}

export const MoreMenu: React.FC<MoreMenuProps> = ({
  onOpenSettings,
  onOpenHelpDocs,
  onClose,
  triggerRef,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);

  const entries: MoreMenuEntry[] = [
    {
      id: "more-menu-settings",
      run: onOpenSettings,
      content: (
        <>
          <MoreMenuSettingsIcon className="more-menu-item-icon" />
          <span>设置</span>
        </>
      ),
    },
    {
      id: "more-menu-help-docs",
      className: "more-menu-item--between",
      run: onOpenHelpDocs,
      content: (
        <>
          <span className="more-menu-item-leading">
            <MoreMenuHelpDocsIcon className="more-menu-item-icon" />
            <span>帮助文档</span>
          </span>
          <MoreMenuExternalLinkIcon className="more-menu-item-icon" />
        </>
      ),
    },
  ];

  const { getItemProps } = useRovingMenu(menuRef, {
    itemSelector: ".more-menu-item",
    itemCount: entries.length,
    triggerRef,
    closeOnActivate: true,
    onRequestClose: onClose,
    onActivate: (i) => entries[i]?.run(),
  });

  // Click-outside + global Escape fallback (the hook only handles Escape from
  // a focused item). Focus returns to the trigger on those in-menu paths.
  // The trigger is excluded from click-outside so clicking it again toggles
  // the menu closed (header 更多). useClickOutside registers the mousedown
  // listener one tick later so the click that just opened this menu is not
  // treated as an outside click.
  useClickOutside({
    refs: [menuRef, ...(triggerRef ? [triggerRef] : [])],
    onClickOutside: onClose,
  });
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
    // triggerRef is a stable prop ref object (callers pass a useRef result), so
    // the listener set still only installs once per mount.
  }, [onClose]);

  return (
    <div ref={menuRef} className="more-menu" data-testid="more-menu">
      {entries.map((entry, i) => (
        <div key={entry.id}>
          <div
            {...getItemProps(i)}
            className={`more-menu-item${entry.className ? ` ${entry.className}` : ""}`}
            role="menuitem"
            data-testid={entry.id}
          >
            {entry.content}
          </div>
        </div>
      ))}
    </div>
  );
};

export default MoreMenu;
