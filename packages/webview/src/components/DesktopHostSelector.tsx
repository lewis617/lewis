import React, {
  useState,
  useRef,
  useEffect,
  useCallback,
  useLayoutEffect,
  useMemo,
} from "react";
import { useRovingMenu } from "../utils/useRovingMenu";
import { useTruncation } from "../utils/useTruncation";
import { isDesktopHost } from "../utils/platform";
import { Tooltip } from "./Tooltip";
import {
  ContextLocalIcon,
  PermCaretIcon,
  QueueEditIcon,
  SshHostIcon,
  WslHostIcon,
} from "./HeaderIcons";
import { DesktopSshConnectionDialog } from "./DesktopSshConnectionDialog";
import type {
  DesktopHostOption,
  DesktopSshConnection,
  DesktopSshConnectionInput,
} from "../types";
import "../styles/DesktopApp.css";

export interface DesktopHostSelectorProps {
  /** Current host id: "local", a saved SSH connection id, or "wsl:<distro>". */
  host?: string;
  /** Selectable SSH host ids (saved connection ids; "local" is always listed). */
  hosts?: string[];
  /** Host-owned option list (order, labels, groups, disabled flags). When
   *  absent the menu falls back to Local + the hosts list. */
  hostOptions?: DesktopHostOption[];
  /** Connection library entries (edit dialog prefill); absent = select-only. */
  sshConnections?: DesktopSshConnection[];
  /** Display name of the current host, when the host supplies one. */
  hostLabel?: string;
  /** Switch the focused pane's host. */
  onSelectHost?: (host: string) => void;
  /** Save one SSH connection (create/edit); host replies desktopSshConnectionResult. */
  onSaveSshConnection?: (
    input: DesktopSshConnectionInput,
    requestId: string,
  ) => void;
  /** Delete one SSH connection; host replies with the same requestId. */
  onDeleteSshConnection?: (id: string, requestId: string) => void;
}

/** Stable empty caps used while the menu is closed. */
const NO_ITEM_CAPS: number[] = [];

/** Group header text per host kind; local never gets a header. */
const GROUP_LABEL: Record<"ssh" | "wsl", string> = {
  wsl: "WSL",
  ssh: "SSH hosts",
};

type MenuRow =
  | { kind: "header"; label: string }
  | { kind: "option"; option: DesktopHostOption; itemIndex: number };

/** Option rows only - what the menu splits its groups into. */
type OptionRow = Extract<MenuRow, { kind: "option" }>;

/** One menu group: a fixed header label (null for local) plus scrollable rows. */
interface MenuBlock {
  label: string | null;
  rows: OptionRow[];
}

/**
 * Split the height left over for the group lists. Every group starts at its
 * natural height; overflow is taken from the longest group first, so a short
 * WSL group keeps every row while a long SSH group scrolls. The equal share
 * (available / groups) is the stop line so over-long groups all stay visible.
 */
const fairShareHeights = (naturals: number[], available: number): number[] => {
  const caps = naturals.slice();
  let deficit = caps.reduce((sum, natural) => sum + natural, 0) - available;
  if (deficit <= 0) return caps;
  const floor = Math.max(0, Math.floor(available / caps.length));
  const byNaturalDesc = caps
    .map((natural, index) => ({ natural, index }))
    .sort((a, b) => b.natural - a.natural);
  for (const { index } of byNaturalDesc) {
    if (deficit <= 0) break;
    const cut = Math.min(caps[index] - floor, deficit);
    if (cut <= 0) continue;
    caps[index] -= cut;
    deficit -= cut;
  }
  if (deficit > 0) {
    const each = Math.ceil(deficit / caps.length);
    for (let i = 0; i < caps.length; i += 1) {
      caps[i] = Math.max(0, caps[i] - each);
    }
  }
  return caps;
};

/**
 * Host dropdown at the top-left of the message input (desktop host, new-session
 * state only), sitting left of the workdir selector.
 *
 * Entries, order, labels and disabled flags all come from the host as
 * hostOptions - this component groups consecutive entries by kind and never
 * parses a host id (WSL ids are "wsl:<distro>"). Without that list it degrades
 * to Local + the hosts array. "Add host..." opens the connection form
 * (DesktopSshConnectionDialog); each SSH row has an edit affordance that opens
 * the same form on that entry. Saving stores the entry in the app's own
 * connection library and never touches ~/.ssh/config.
 *
 * Same dropdown pattern as DesktopWorkdirSelector: relative container, trigger,
 * menu expanding upward (bottom:100%) - the input sits at the bottom of the
 * viewport and a native select popup would be clipped. Keyboard model shared
 * too: roving tabindex + Arrow keys via useRovingMenu.
 */
export const DesktopHostSelector: React.FC<DesktopHostSelectorProps> = ({
  host = "local",
  hosts,
  hostOptions,
  sshConnections,
  hostLabel,
  onSelectHost,
  onSaveSshConnection,
  onDeleteSshConnection,
}) => {
  /** Connection dialog: {} = create, { id } = edit that entry. The dialog
   *  posts its own request and waits for a requestId-matched reply. */
  const [editing, setEditing] = useState<{ id?: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuBoxRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);

  // Selectable entries. Some mount paths render before the host list arrives.
  const options: DesktopHostOption[] = useMemo(() => {
    if (hostOptions && hostOptions.length > 0) return hostOptions;
    const fallback: DesktopHostOption[] = [
      { id: "local", label: "Local", kind: "local" },
    ];
    for (const h of hosts ?? []) {
      fallback.push({ id: h, label: h, kind: "ssh" });
    }
    return fallback;
  }, [hostOptions, hosts]);

  /** Menu rows: a header before each non-local group, options in host order. */
  const rows = useMemo(() => {
    const out: MenuRow[] = [];
    let lastKind: DesktopHostOption["kind"] | null = null;
    let itemIndex = 0;
    for (const option of options) {
      if (option.kind !== "local" && option.kind !== lastKind) {
        out.push({ kind: "header", label: GROUP_LABEL[option.kind] });
      }
      lastKind = option.kind;
      out.push({ kind: "option", option, itemIndex });
      itemIndex += 1;
    }
    return out;
  }, [options]);

  const selectHost = useCallback(
    (id: string) => {
      setEditing(null);
      if (id !== host) onSelectHost?.(id);
    },
    [host, onSelectHost],
  );

  // The add entry is the last menu row (itemIndex === options.length).
  const addItemIndex = options.length;

  const { open, openMenu, closeReturningFocus, getItemProps } = useRovingMenu(
    menuRef,
    {
      itemSelector: ".desktop-workdir-menu-item",
      itemCount: options.length + 1,
      triggerRef,
      closeOnActivate: false,
      onActivate: (i) => {
        if (i === addItemIndex) {
          setEditing({});
          closeReturningFocus();
          return;
        }
        const option = options[i];
        // Disabled entries (WSL 1 distros) keep their slot so the roving
        // indices stay aligned with the DOM, but activating them does nothing.
        if (!option || option.disabled) return;
        selectHost(option.id);
        closeReturningFocus();
      },
    },
  );

  // Truncated host names get the custom tooltip (desktop only; mirrors the
  // branch menu using the same utils/useTruncation measurement).
  const desktopHost = isDesktopHost();
  const { register: registerName, truncated } = useTruncation(
    open && desktopHost,
    options.map((option) => option.id).join("\n"),
  );

  const openEdit = useCallback(
    (id: string) => {
      setEditing({ id });
      closeReturningFocus();
    },
    [closeReturningFocus],
  );

  /** Entry being edited: missing id (just deleted) falls back to create. */
  const editingConnection = editing?.id
    ? sshConnections?.find((connection) => connection.id === editing.id)
    : undefined;

  const isLocal = host === "local";
  const current = options.find((o) => o.id === host);
  const triggerText = isLocal ? "Local" : (hostLabel ?? current?.label ?? host);
  // The trigger icon follows the current host kind (local desktop icon, SSH
  // host icon, WSL penguin), keeping name and caret positions identical.
  const triggerKind = isLocal ? "local" : (current?.kind ?? "ssh");

  // Split the menu into Local + one block per host group: group headers stay
  // fixed and only the items inside each group scroll. Only the leading Local
  // block is pinned: useRovingMenu locates items via querySelectorAll[index],
  // so DOM order must match itemIndex order.
  const blocks = useMemo(() => {
    const out: MenuBlock[] = [];
    for (const row of rows) {
      if (row.kind === "header") out.push({ label: row.label, rows: [] });
      else if (out.length === 0) out.push({ label: null, rows: [row] });
      else out[out.length - 1].rows.push(row);
    }
    return out;
  }, [rows]);
  const pinnedBlock = blocks[0]?.label === null ? blocks[0] : null;
  const scrollBlocks = pinnedBlock ? blocks.slice(1) : blocks;

  // Per-group item-area height caps, computed by fairShareHeights.
  const [measuredItemCaps, setMeasuredItemCaps] = useState<number[]>([]);
  const [resizeTick, setResizeTick] = useState(0);
  useEffect(() => {
    if (!open) return;
    const onResize = () => setResizeTick((tick) => tick + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const menu =
      menuRef.current?.querySelector<HTMLElement>(".desktop-host-menu");
    if (!menu) return;
    const lists = Array.from(
      menu.querySelectorAll<HTMLElement>(".desktop-host-menu-items"),
    );
    // Single group: flex: 1 1 auto is enough, no measurement needed.
    if (lists.length < 2) {
      setMeasuredItemCaps((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const style = getComputedStyle(menu);
    const padding =
      parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const cap = parseFloat(style.maxHeight);
    const border =
      parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    const inner =
      style.boxSizing === "border-box" ? cap - padding - border : cap;
    // Fixed pieces (Local row, group headers, separators, add entry) do not
    // take part in the split - subtract them first.
    let chrome = 0;
    for (const child of Array.from(menu.children)) {
      if (child.classList.contains("desktop-host-menu-group")) {
        const label = child.querySelector(":scope > .desktop-host-menu-label");
        chrome += label instanceof HTMLElement ? label.offsetHeight : 0;
      } else {
        chrome += (child as HTMLElement).offsetHeight;
      }
    }
    const available = inner - chrome;
    if (!(available > 0)) {
      setMeasuredItemCaps((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const caps = fairShareHeights(
      lists.map((list) => list.scrollHeight),
      available,
    );
    setMeasuredItemCaps((prev) =>
      prev.length === caps.length && prev.every((v, i) => v === caps[i])
        ? prev
        : caps,
    );
  }, [open, scrollBlocks, resizeTick]);

  const itemCaps = open ? measuredItemCaps : NO_ITEM_CAPS;

  const renderOption = (row: OptionRow) => {
    const showTip = desktopHost && truncated.includes(row.option.id);
    const name = (
      <span
        className="desktop-workdir-menu-name"
        ref={registerName(row.option.id)}
      >
        {row.option.label}
      </span>
    );
    const itemClass =
      "desktop-workdir-menu-item" +
      (row.option.disabled ? " desktop-workdir-menu-item-disabled" : "");
    return (
      <div
        key={row.option.id}
        className={itemClass}
        role="option"
        aria-selected={row.option.id === host}
        aria-disabled={row.option.disabled ? true : undefined}
        {...getItemProps(row.itemIndex)}
        title={
          desktopHost
            ? undefined
            : row.option.disabled
              ? row.option.hint
              : row.option.label
        }
        data-testid={
          row.option.kind === "local"
            ? "desktop-host-local"
            : "desktop-host-item"
        }
        data-host-id={row.option.id}
        data-host-kind={row.option.kind}
      >
        {row.option.kind === "local" && (
          <ContextLocalIcon className="desktop-host-icon" />
        )}
        {row.option.kind === "ssh" && (
          <SshHostIcon className="desktop-host-icon" />
        )}
        {row.option.kind === "wsl" && (
          <WslHostIcon className="desktop-host-icon" />
        )}
        {showTip ? (
          <Tooltip
            text={row.option.label}
            position="right"
            rightEdgeRef={menuBoxRef}
            className="desktop-row-name-tip"
            multiline
          >
            {name}
          </Tooltip>
        ) : (
          name
        )}
        {row.option.disabled && row.option.hint && (
          <span className="desktop-host-item-hint">{row.option.hint}</span>
        )}
        {row.option.kind === "ssh" && (
          <button
            type="button"
            className="desktop-host-item-edit"
            data-testid="desktop-host-edit"
            aria-label={"Edit connection " + row.option.label}
            title="Edit connection"
            onClick={(e) => {
              e.stopPropagation();
              openEdit(row.option.id);
            }}
          >
            <QueueEditIcon />
          </button>
        )}
      </div>
    );
  };

  const groupClass = (index: number) =>
    "desktop-host-menu-group" +
    (itemCaps[index] === undefined ? "" : " desktop-host-menu-group-capped");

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
        {triggerKind === "ssh" ? (
          <SshHostIcon className="desktop-host-icon" />
        ) : triggerKind === "wsl" ? (
          <WslHostIcon className="desktop-host-icon" />
        ) : (
          <ContextLocalIcon className="desktop-host-icon" />
        )}
        <span className="desktop-host-name">{triggerText}</span>
        <PermCaretIcon className="desktop-host-caret" />
      </div>
      {open && (
        <div
          className="desktop-workdir-menu desktop-host-menu"
          role="listbox"
          ref={menuBoxRef}
          data-testid="desktop-host-menu"
        >
          {pinnedBlock && (
            <div className="desktop-host-menu-pinned">
              {pinnedBlock.rows.map(renderOption)}
              {scrollBlocks.length > 0 && (
                <div className="desktop-workdir-menu-separator" />
              )}
            </div>
          )}
          {scrollBlocks.map((block, index) => (
            <div
              className={groupClass(index)}
              key={block.label ?? "ungrouped"}
            >
              {block.label && (
                <div className="desktop-workdir-menu-label desktop-host-menu-label">
                  {block.label}
                </div>
              )}
              <div
                className="desktop-host-menu-items"
                style={
                  itemCaps[index] === undefined
                    ? undefined
                    : { maxHeight: itemCaps[index] }
                }
              >
                {block.rows.map(renderOption)}
              </div>
            </div>
          ))}
          <div className="desktop-workdir-menu-separator" />
          <div
            className="desktop-workdir-menu-item"
            role="option"
            aria-selected={false}
            {...getItemProps(addItemIndex)}
            data-testid="desktop-host-add-entry"
          >
            <span className="codicon codicon-add"></span>
            <span>Add host...</span>
          </div>
        </div>
      )}
      {editing && (
        <DesktopSshConnectionDialog
          key={editing.id ?? "new"}
          connection={editingConnection}
          connections={sshConnections ?? []}
          onSave={onSaveSshConnection}
          onDelete={onDeleteSshConnection}
          onCancel={() => setEditing(null)}
        />
      )}
    </div>
  );
};

export default DesktopHostSelector;
