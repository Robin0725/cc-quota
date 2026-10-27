// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { BoardWindow } from "./BoardWindow";
import { EdgeBoard } from "./EdgeBoard";
import { mockBoard } from "../lib/board";

const today = new Date(2026, 9, 27);
const data = mockBoard(today);

describe("BoardWindow", () => {
  afterEach(cleanup);

  it("starts on the status view with a tag and count per category", () => {
    const { container } = render(<BoardWindow preview={data} today={today} />);
    const heads = [...container.querySelectorAll(".bd-column-head")].map((head) => head.textContent);
    expect(heads).toEqual(["BUG3", "数值平衡2", "UI/UX3", "美术动效4", "剧情文案2", "开发3", "宣发1", "工具流程2"]);
  });

  it("switches between the three views", () => {
    const { container, getByRole } = render(<BoardWindow preview={data} today={today} />);
    fireEvent.click(getByRole("button", { name: /清单视图/ }));
    expect(container.querySelectorAll(".bd-table tbody tr")).toHaveLength(20);
    expect([...container.querySelectorAll(".bd-table th")].map((cell) => cell.textContent?.replace(/ [▲▼]/, ""))).toEqual(["标题", "项目", "线", "类别", "状态", "来源", "日期", "截止"]);
    fireEvent.click(getByRole("button", { name: /日历视图/ }));
    expect(container.querySelector(".bd-cal-weeks")).not.toBeNull();
    expect(container.querySelector('[data-day="2026-10-27"]')?.className).toContain("is-today");
    fireEvent.click(getByRole("button", { name: /状态视图/ }));
    expect(container.querySelector(".bd-columns")).not.toBeNull();
  });

  it("filters by project chips and by the search box", () => {
    const { container, getByRole, getByPlaceholderText } = render(<BoardWindow preview={data} today={today} />);
    fireEvent.click(getByRole("button", { name: "自走棋" }));
    const heads = [...container.querySelectorAll(".bd-column-head")].map((head) => head.textContent);
    expect(heads).toEqual(["BUG0", "数值平衡0", "UI/UX1", "美术动效0", "剧情文案0", "开发2", "宣发1", "工具流程0"]);
    fireEvent.click(getByRole("button", { name: "工具间" }));
    expect(container.querySelectorAll(".bd-card")).toHaveLength(6);
    fireEvent.change(getByPlaceholderText("搜索标题、线、摘要"), { target: { value: "遗物" } });
    expect([...container.querySelectorAll(".bd-card-title")].map((node) => node.textContent)).toEqual(["遗物升级系统"]);
  });

  it("folds status groups: 已完成 starts folded, others open, and a click toggles", () => {
    const { container } = render(<BoardWindow preview={data} today={today} />);
    const bug = container.querySelector('[aria-label="BUG"]') as HTMLElement;
    const heads = within(bug).getAllByRole("button", { expanded: undefined }).filter((node) => node.className === "bd-group-head");
    expect(heads.map((node) => [node.textContent, node.getAttribute("aria-expanded")])).toEqual([["进行中1", "true"], ["待办1", "true"], ["已完成1", "false"]]);
    expect(bug.querySelectorAll(".bd-card")).toHaveLength(2);
    fireEvent.click(heads[2]);
    expect(bug.querySelectorAll(".bd-card")).toHaveLength(3);
    fireEvent.click(heads[0]);
    expect(bug.querySelectorAll(".bd-card")).toHaveLength(2);
  });

  it("sorts the list by a clicked header and opens the drawer on a click", () => {
    const { container, getByRole, getByText } = render(<BoardWindow preview={data} today={today} />);
    fireEvent.click(getByRole("button", { name: /清单视图/ }));
    fireEvent.click(getByRole("button", { name: "标题" }));
    const first = () => container.querySelector(".bd-table tbody tr .bd-cell-title")?.textContent;
    const ascending = first();
    fireEvent.click(getByRole("button", { name: /标题/ }));
    expect(first()).not.toBe(ascending);
    fireEvent.click(getByText("构筑深度"));
    expect(container.querySelector(".bd-drawer h2")?.textContent).toBe("构筑深度");
    expect(container.querySelector(".bd-open")).not.toBeNull();
  });

  it("calendar puts 截止 first, 完成日 next, and shows +N when a day is full", () => {
    const crowded = { ...data, 卡: data.卡.map((card, index) => (index < 5 ? { ...card, 截止: "2026-10-28" } : card)) };
    const { container, getByRole } = render(<BoardWindow preview={crowded} today={today} />);
    fireEvent.click(getByRole("button", { name: /日历视图/ }));
    const cell = container.querySelector('[data-day="2026-10-28"]') as HTMLElement;
    expect(cell.querySelectorAll(".bd-chip--due")).toHaveLength(3);
    expect(cell.querySelector(".bd-more")?.textContent).toBe("+3");
    const done = data.卡.find((card) => card.id === "mock:12")!;
    const doneCell = container.querySelector(`[data-day="${done.完成日}"]`) as HTMLElement;
    expect(doneCell.querySelector(".bd-chip--done")).not.toBeNull();
  });
});

describe("EdgeBoard", () => {
  afterEach(cleanup);

  it("shows the open counts and opens the board on click", () => {
    let opened = 0;
    const { container } = render(<EdgeBoard data={data} language="zh-CN" onOpen={() => { opened += 1; }} />);
    expect(container.querySelector(".ep-machine-head")?.textContent).toBe("任务等你 3 · 待办 7 · 进行中 6");
    fireEvent.click(container.querySelector(".ep-machine-head")!);
    expect(opened).toBe(1);
  });
});
