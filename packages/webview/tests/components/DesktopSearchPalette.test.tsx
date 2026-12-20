import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DesktopSearchPalette } from "../../src/components/DesktopSearchPalette";
import { buildDesktopActions } from "../../src/utils/desktopActions";

describe("DesktopSearchPalette actions", () => {
  it("shows Restart daemon and dispatches that action when clicked", () => {
    const onRunAction = vi.fn();
    const onClose = vi.fn();
    render(
      <DesktopSearchPalette
        open
        onClose={onClose}
        sessionTree={[]}
        actions={buildDesktopActions()}
        onRunAction={onRunAction}
        onSelectSession={vi.fn()}
      />,
    );

    const row = document.querySelector(
      '[data-action-key="restartDaemon"]',
    ) as HTMLElement | null;
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("Restart daemon");
    fireEvent.click(row!);

    expect(onRunAction).toHaveBeenCalledTimes(1);
    expect(onRunAction.mock.calls[0][0]).toMatchObject({
      key: "restartDaemon",
      target: { kind: "restartDaemon" },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
