import React, { useMemo, useRef } from "react";
import { useRovingMenu } from "../utils/useRovingMenu";
import { ContextLocalIcon, PermCaretIcon } from "./HeaderIcons";
import type { DesktopHostOption } from "../types";
import "../styles/DesktopApp.css";

export interface DesktopHostSelectorProps {
  /** Current host id. The S1 desktop host is local-only; defaults to 'local'. */
  host?: string;
  /** Kept for host-prop compatibility; only 'local' is selectable. */
  hosts?: string[];
  /** Host-owned option list (local-only on S1). */
  hostOptions?: DesktopHostOption[];
  /** Display name of the current host, when the host supplies one. */
  hostLabel?: string;
  /** Switch the focused pane's host. */
  onSelectHost?: (host: string) => void;
}

const LOCAL_OPTION: DesktopHostOption = {
  id: "local",
  label: "本地",
  kind: "local",
};

/**
 * Host dropdown at the top-left of the message input (desktop host, new-session
 * state only), sitting left of the workdir selector. The S1 desktop host is
 * local-only, so this renders just the local host entry and has no remote host
 * creation flow.
 *
 * Same dropdown pattern as DesktopWorkdirSelector: relative container, trigger,
 * absolutely-positioned menu expanding UPWARD (bottom:100%) — the input sits at
 * the bottom of the viewport and a native <select> popup would be clipped.
 * Keyboard model shared too: roving tabindex + Arrow keys via useRovingMenu.
 */
export const DesktopHostSelector: React.FC<DesktopHostSelectorProps> = ({
  host = "local",
  hostOptions,
  hostLabel,
  onSelectHost,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);

  // Only the local option is supported by the S1 desktop host. Filter any
  // non-local entries a host might still push so the menu stays local-only.
  const options = useMemo<DesktopHostOption[]>(() => {
    const local = (hostOptions ?? []).filter(
      (option) => option.kind === "local",
    );
    return local.length > 0 ? local : [LOCAL_OPTION];
  }, [hostOptions]);

  const selectHost = (id: string) => {
    if (id !== host) onSelectHost?.(id);
  };

  const { open, openMenu, closeReturningFocus, getItemProps } = useRovingMenu(
    menuRef,
    {
      itemSelector: ".desktop-workdir-menu-item",
      itemCount: options.length,
      triggerRef,
      closeOnActivate: true,
      onActivate: (i) => {
        const option = options[i];
        if (!option || option.disabled) return;
        selectHost(option.id);
      },
    },
  );

  const current = options.find((option) => option.id === host);
  const triggerText = hostLabel ?? current?.label ?? options[0]?.label ?? "本地";

  return (
    <div className="desktop-host-container" ref={menuRef}>
      <div
        className="desktop-host-trigger"
        ref={triggerRef}
        onClick={() => {
          if (open) closeReturningFocus();
          else openMenu();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openMenu();
          } else if (e.key === "Escape" && open) {
            e.preventDefault();
            closeReturningFocus();
          }
        }}
        title={triggerText}
        data-testid="desktop-host"
        aria-expanded={open}
        aria-haspopup="listbox"
        role="button"
        tabIndex={0}
      >
        <ContextLocalIcon className="desktop-host-icon" />
        <span className="desktop-host-name">{triggerText}</span>
        <PermCaretIcon className="desktop-host-caret" />
      </div>
      {open && (
        <div
          className="desktop-workdir-menu desktop-host-menu"
          role="listbox"
          data-testid="desktop-host-menu"
        >
          {options.map((option, index) => (
            <div
              key={option.id}
              className={`desktop-workdir-menu-item${
                option.disabled ? " desktop-workdir-menu-item-disabled" : ""
              }`}
              role="option"
              aria-selected={option.id === host}
              aria-disabled={option.disabled ? true : undefined}
              {...getItemProps(index)}
              title={option.disabled ? option.hint : option.label}
              data-testid="desktop-host-local"
              data-host-id={option.id}
              data-host-kind={option.kind}
            >
              <ContextLocalIcon className="desktop-host-icon" />
              <span className="desktop-workdir-menu-name">{option.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default DesktopHostSelector;
