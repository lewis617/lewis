import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OutputsCard } from "../../src/components/sessionRailCards/OutputsCard";

describe("OutputsCard", () => {
  it("renders file rows without +/- line counts and opens the file when clicked", () => {
    const onOpen = vi.fn();
    // 旧调用方即使还带着 lines，产出卡也不该画出「+N −M」：行点开的是普通
    // 文件面板而不是 diff，行数统计属于 Changes/diff 视图。
    const items = [
      {
        path: "/repo/src/app.ts",
        label: "app.ts",
        lines: { additions: 12, deletions: 3 },
      },
      {
        path: "/repo/src/workflow.ts",
        label: "workflow.ts",
        lines: { additions: 40, deletions: 7 },
      },
    ];
    render(<OutputsCard items={items} onOpen={onOpen} />);

    const row = screen.getByTestId("outputs-row-0");
    expect(row).toHaveTextContent("app.ts");
    expect(row).not.toHaveTextContent("+12");
    expect(row).not.toHaveTextContent("−3");
    expect(row.textContent).not.toMatch(/[+−]\d+/);
    expect(row.querySelector(".session-rail-output-counts")).toBeNull();
    expect(row.querySelector("[data-file-type-icon]")).not.toBeNull();

    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("/repo/src/app.ts");
  });

  it("keeps the folder label for same-name files", () => {
    const onOpen = vi.fn();
    render(
      <OutputsCard
        items={[
          { path: "/repo/src/a/index.ts", label: "src/a/index.ts" },
          { path: "/repo/src/b/index.ts", label: "src/b/index.ts" },
        ]}
        onOpen={onOpen}
      />,
    );

    const first = screen.getByTestId("outputs-row-0");
    const second = screen.getByTestId("outputs-row-1");
    expect(first).toHaveTextContent("index.ts");
    expect(first).toHaveTextContent("a");
    expect(second).toHaveTextContent("b");
    expect(first.querySelector("[data-file-type-icon]")).not.toBeNull();
    expect(first.querySelector(".session-rail-output-counts")).toBeNull();
  });
});
