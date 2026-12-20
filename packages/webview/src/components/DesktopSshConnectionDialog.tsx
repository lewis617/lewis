import React, { useEffect, useRef, useState } from "react";
import { useHostMessage } from "../utils/useHostMessage";
import { isDesktopHost } from "../utils/platform";
import { ConversationCloseIcon } from "./HeaderIcons";
import type {
  DesktopSshConnection,
  DesktopSshConnectionInput,
} from "../types";
import "../styles/DesktopSshConnectionDialog.css";

/** Explanation shown on the delete confirmation step (single string: JSX
 *  collapses newlines into spaces). */
const DELETE_CONFIRM_TEXT =
  "After deleting, sessions on this host will no longer reconnect and the host disappears from the list. Session history and recent directories are kept - add the same host again to connect back to them.";

/** Focusable elements the modal focus trap cycles through (recomputed each
 *  time: the delete step swaps the form out). */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** Fields the local validation can point at. */
type FieldKey = "host" | "port";

/** One form error. A field error sits under that control; without a field it
 *  is a form-level error (host-reported save/delete failure). */
interface FormError {
  field?: FieldKey;
  message: string;
}

/** Error row ids referenced by aria-describedby on the inputs. */
const FIELD_ERROR_ID: Record<FieldKey, string> = {
  host: "ssh-conn-host-error",
  port: "ssh-conn-port-error",
};

export interface SshConnectionResult {
  ok: boolean;
  error?: string;
}

interface DesktopSshConnectionDialogProps {
  /** Existing entry when editing; absent when creating. */
  connection?: DesktopSshConnection;
  /** Current connection library (duplicate check + which entry is edited). */
  connections: DesktopSshConnection[];
  /** Save (id present = edit); the host answers with desktopSshConnectionResult. */
  onSave?: (input: DesktopSshConnectionInput, requestId: string) => void;
  /** Delete an existing entry (after the confirmation step). */
  onDelete?: (id: string, requestId: string) => void;
  /** Close the dialog: cancel, saved, deleted all end here. */
  onCancel: () => void;
}

/**
 * Inline host-field validation. The host runs the authoritative copy
 * (sshHosts.validateSshConnectionInput) - this mirror gives instant feedback
 * while typing. Keep the rules in sync when either side changes.
 */
const validateForm = (
  draft: { name: string; host: string; port: string; identityFile: string },
  connections: DesktopSshConnection[],
  editingId: string | undefined,
): FormError | null => {
  const host = draft.host.trim();
  if (!host) {
    return {
      field: "host",
      message: "Host is required (user@hostname or an ~/.ssh/config alias)",
    };
  }
  if (/^ssh:\/\//i.test(host)) {
    return { field: "host", message: "Drop the ssh:// prefix - use user@hostname" };
  }
  if (/\s/.test(host)) {
    return { field: "host", message: "Host cannot contain spaces" };
  }
  if (host.startsWith("-")) {
    return { field: "host", message: "Host cannot start with -" };
  }
  if (/^(?:[^:@\s]+@)?[^:\s]+:\d+$/.test(host)) {
    return {
      field: "host",
      message: "Put the port in the port field; the host field takes a host or alias",
    };
  }
  if (!/^[A-Za-z0-9._:@[\]%~-]+$/.test(host)) {
    return {
      field: "host",
      message: "Host may only contain letters, digits, . - _ : @ [ ] % ~",
    };
  }
  const port = draft.port.trim();
  if (port) {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      return { field: "port", message: "Port must be a number between 1 and 65535" };
    }
  }
  const duplicate = connections.find(
    (connection) => connection.id !== editingId && connection.host === host,
  );
  if (duplicate) {
    return {
      field: "host",
      message: "A connection already uses this host: " + (duplicate.name || duplicate.host),
    };
  }
  return null;
};

/**
 * SSH connection form (centered modal): name / host / port / private key.
 * Saving writes to the app's own connection library - ~/.ssh/config is never
 * touched. Editing reuses the same form; deleting asks for confirmation first
 * because it changes where sessions on that host can reconnect from.
 *
 * Responses are request/response (desktopSshConnectionResult + requestId): the
 * host is the single authority for validation and persistence, so failures
 * (duplicate host, write failure) stay visible inside the dialog.
 */
export const DesktopSshConnectionDialog: React.FC<
  DesktopSshConnectionDialogProps
> = ({ connection, connections, onSave, onDelete, onCancel }) => {
  const [name, setName] = useState(connection?.name ?? "");
  const [host, setHost] = useState(connection?.host ?? "");
  const [port, setPort] = useState(
    connection?.port === undefined ? "" : String(connection.port),
  );
  const [identityFile, setIdentityFile] = useState(
    connection?.identityFile ?? "",
  );
  const [error, setError] = useState<FormError | null>(null);
  // Busy while a save/delete is in flight: blocks repeated Enter / clicks.
  const [busy, setBusy] = useState(false);
  // Second step of delete: explain the impact before executing.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const hostRef = useRef<HTMLInputElement>(null);
  const portRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const requestSeq = useRef(0);
  /** In-flight request: only its own requestId reply resolves it. */
  const pending = useRef<{
    requestId: string;
    resolve: (result: SshConnectionResult) => void;
  } | null>(null);

  // Return focus to the trigger when the dialog closes. The mount path
  // (DesktopHostSelector) calls closeReturningFocus() before mounting, so the
  // activeElement at mount time is the fallback target. This effect must run
  // before the focus-the-form effect below.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const active = document.activeElement;
    returnFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
  }, []);
  useEffect(
    () => () => {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (!target?.isConnected) return;
      // Defer one frame: clicking the overlay closes via onMouseDown and the
      // browser default moves focus to body after the listener runs.
      requestAnimationFrame(() => {
        const current = document.activeElement;
        if (
          current !== null &&
          current !== document.body &&
          current !== document.documentElement
        ) {
          return;
        }
        if (target.isConnected) target.focus();
      });
    },
    [],
  );

  useEffect(() => {
    // Creating: the host field is the usual first edit. Editing: select the
    // whole host value (renaming usually replaces it).
    hostRef.current?.focus();
    if (connection) hostRef.current?.select();
  }, [connection]);

  useHostMessage((message) => {
    if (message.command !== "desktopSshConnectionResult") return;
    const waiting = pending.current;
    if (!waiting || message.requestId !== waiting.requestId) return;
    pending.current = null;
    waiting.resolve({ ok: Boolean(message.ok), error: message.error });
  });

  /** Send one request and wait for its own reply (requestId-matched). */
  const send = (
    post: (requestId: string) => void,
  ): Promise<SshConnectionResult> =>
    new Promise((resolve) => {
      requestSeq.current += 1;
      const requestId =
        "ssh-conn-" + requestSeq.current + "-" + Date.now().toString(36);
      pending.current = { requestId, resolve };
      post(requestId);
    });

  const submit = async () => {
    if (busy || !onSave) return;
    const validation = validateForm(
      { name, host, port, identityFile },
      connections,
      connection?.id,
    );
    if (validation) {
      setError(validation);
      (validation.field === "port" ? portRef : hostRef).current?.focus();
      return;
    }
    setError(null);
    setBusy(true);
    const result = await send((requestId) =>
      onSave(
        {
          id: connection?.id,
          name: name.trim(),
          host: host.trim(),
          port: port.trim() || undefined,
          identityFile: identityFile.trim() || undefined,
        },
        requestId,
      ),
    );
    setBusy(false);
    if (!result.ok) {
      setError({ field: "host", message: result.error ?? "Failed to save" });
      hostRef.current?.focus();
      return;
    }
    // Saved: close; the list refreshes via the host desktopWorkdirState push.
    onCancel();
  };

  const submitDelete = async () => {
    if (busy || !connection || !onDelete) return;
    setError(null);
    setBusy(true);
    const result = await send((requestId) => onDelete(connection.id, requestId));
    setBusy(false);
    if (!result.ok) {
      setError({ message: result.error ?? "Failed to delete" });
      return;
    }
    onCancel();
  };

  const onFieldKeyDown = (e: React.KeyboardEvent) => {
    // Keep keys inside the dialog from reaching app-level shortcuts.
    e.stopPropagation();
    // Enter during IME composition commits the composition, not the form.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void submit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };

  /**
   * Focus trap + dialog-level Escape handling, on the capture phase: input
   * handlers stopPropagation, so the bubble phase would miss Tab there.
   */
  const onDialogKeyDownCapture = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
      return;
    }
    if (e.key !== "Tab") return;
    const root = dialogRef.current;
    if (!root) return;
    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    ).filter((el) => el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    const outside = !active || !root.contains(active);
    if (e.shiftKey) {
      if (outside || active === first) {
        e.preventDefault();
        last.focus();
      }
    } else if (outside || active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const editing = Boolean(connection);
  const title = editing ? "Edit SSH connection" : "Add SSH connection";
  const formError = error && !error.field ? error : null;
  const fieldError = (key: FieldKey) =>
    error?.field === key ? (
      <div
        className="ssh-conn-error"
        id={FIELD_ERROR_ID[key]}
        role="alert"
        data-testid="desktop-ssh-error"
      >
        {error.message}
      </div>
    ) : null;

  return (
    <div
      className="ssh-conn-overlay"
      data-testid="desktop-ssh-connection-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="ssh-conn-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="desktop-ssh-connection-dialog"
        onKeyDownCapture={onDialogKeyDownCapture}
      >
        {isDesktopHost() && (
          <button
            type="button"
            className="ssh-conn-close"
            data-testid="desktop-ssh-close"
            onClick={onCancel}
            aria-label="Close"
            title="Close"
          >
            <ConversationCloseIcon className="ssh-conn-close-icon" />
          </button>
        )}
        <div className="ssh-conn-title">{title}</div>

        {confirmingDelete ? (
          <div
            className="ssh-conn-confirm"
            data-testid="desktop-ssh-delete-confirm"
          >
            {DELETE_CONFIRM_TEXT}
          </div>
        ) : (
          <div className="ssh-conn-fields">
            <label className="ssh-conn-field">
              <span className="ssh-conn-label">Name</span>
              <input
                className="ssh-conn-input"
                data-testid="desktop-ssh-name"
                value={name}
                placeholder="Leave empty to use the host"
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={onFieldKeyDown}
              />
            </label>
            <label className="ssh-conn-field">
              <span className="ssh-conn-label">Host</span>
              <input
                ref={hostRef}
                className="ssh-conn-input"
                data-testid="desktop-ssh-host"
                value={host}
                placeholder="user@hostname or an alias from ~/.ssh/config"
                aria-invalid={error?.field === "host" ? true : undefined}
                aria-describedby={
                  error?.field === "host" ? FIELD_ERROR_ID.host : undefined
                }
                onChange={(e) => {
                  setHost(e.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={onFieldKeyDown}
              />
              {fieldError("host")}
            </label>
            <label className="ssh-conn-field">
              <span className="ssh-conn-label">Port</span>
              <input
                ref={portRef}
                className="ssh-conn-input"
                data-testid="desktop-ssh-port"
                value={port}
                inputMode="numeric"
                placeholder="22"
                aria-invalid={error?.field === "port" ? true : undefined}
                aria-describedby={
                  error?.field === "port" ? FIELD_ERROR_ID.port : undefined
                }
                onChange={(e) => {
                  setPort(e.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={onFieldKeyDown}
              />
              {fieldError("port")}
            </label>
            <label className="ssh-conn-field">
              <span className="ssh-conn-label">Private key</span>
              <input
                className="ssh-conn-input"
                data-testid="desktop-ssh-identity"
                value={identityFile}
                placeholder="~/.ssh/id_ed25519 (leave empty to let ssh decide)"
                onChange={(e) => {
                  setIdentityFile(e.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={onFieldKeyDown}
              />
            </label>
          </div>
        )}

        {formError && (
          <div
            className="ssh-conn-error"
            role="alert"
            data-testid="desktop-ssh-error"
          >
            {formError.message}
          </div>
        )}

        <div className="ssh-conn-actions">
          {editing && !confirmingDelete && (
            <button
              type="button"
              className="ssh-conn-btn ssh-conn-btn--danger"
              data-testid="desktop-ssh-delete"
              disabled={busy}
              onClick={() => {
                setError(null);
                setConfirmingDelete(true);
              }}
            >
              Delete
            </button>
          )}
          <div className="ssh-conn-actions-right">
            {confirmingDelete ? (
              <>
                <button
                  type="button"
                  className="ssh-conn-btn ssh-conn-btn--ghost"
                  data-testid="desktop-ssh-delete-cancel"
                  disabled={busy}
                  onClick={() => {
                    setConfirmingDelete(false);
                    setError(null);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="ssh-conn-btn ssh-conn-btn--danger-solid"
                  data-testid="desktop-ssh-delete-confirm-button"
                  disabled={busy}
                  onClick={() => void submitDelete()}
                >
                  Delete
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="ssh-conn-btn ssh-conn-btn--ghost"
                  data-testid="desktop-ssh-cancel"
                  onClick={onCancel}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="ssh-conn-btn ssh-conn-btn--primary"
                  data-testid="desktop-ssh-save"
                  disabled={busy}
                  onClick={() => void submit()}
                >
                  Save
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default DesktopSshConnectionDialog;
