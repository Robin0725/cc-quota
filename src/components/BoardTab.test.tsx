// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { EdgePanel } from "./EdgePanel";
import { mockBoard } from "../lib/board";
import { mockClaudeWindowsReport } from "../lib/bridge";
import type { BoardData } from "../types";

const bridge = vi.hoisted(() => ({ runBoardAction: vi.fn(), fetchBoard: vi.fn() }));
vi.mock("../lib/bridge", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/bridge")>()), runBoardAction: bridge.runBoardAction, fetchBoard: bridge.fetchBoard }));

const now = new Date(2026, 9, 27, 12, 0, 0);
const nowSeconds = Math.floor(now.getTime() / 1000);

function panel(board: BoardData = mockBoard(now), drawer: "closed" | "half" | "full" = "half") {
  return render(<EdgePanel preview={{ report: mockClaudeWindowsReport(nowSeconds), nowSeconds, board, drawer }} />);
}
const drawerState = (container: HTMLElement) => container.querySelector(".bt-drawer")!.className.match(/is-(closed|half|full)/)![1];
const text = (el: Element | null | undefined) => el?.textContent ?? "";
const click = (el: Element | null) => fireEvent.click(el!);

describe("task tab", () => {
  beforeEach(() => {
    bridge.runBoardAction.mockReset().mockResolvedValue({ ok: true, msg: "已发给指挥台" });
    bridge.fetchBoard.mockReset().mockResolvedValue({ data: mockBoard(now), scriptMissing: false, runFailed: false });
  });
  afterEach(cleanup);

  it("quota page stays put; the dock opens the drawer, the handle and buttons move it between half, full and closed", () => {
    const { container } = panel(mockBoard(now), "closed");
    expect(container.querySelector(".ep-rows")).not.toBeNull();
    expect(container.querySelector(".ep-tabs")).toBeNull();
    expect(drawerState(container)).toBe("closed");
    const dock = container.querySelector(".bt-dock")!;
    expect(dock.className).toContain("has-wait");
    expect(text(dock.querySelector(".bt-dock-num"))).toBe("3");
    click(dock);
    expect(drawerState(container)).toBe("half");
    expect(container.querySelector(".ep-rows")).not.toBeNull();
    const grab = container.querySelector(".bt-grab")!;
    fireEvent.pointerDown(grab, { clientY: 300 });
    fireEvent.pointerUp(grab, { clientY: 200 });
    expect(drawerState(container)).toBe("full");
    fireEvent.pointerDown(grab, { clientY: 200 });
    fireEvent.pointerUp(grab, { clientY: 300 });
    expect(drawerState(container)).toBe("half");
    click(container.querySelector(".bt-head .bt-icon"));
    expect(drawerState(container)).toBe("full");
    click(container.querySelector(`.bt-head .bt-icon[aria-label="收起"]`));
    expect(drawerState(container)).toBe("closed");
  });

  it("the dock is calm when nothing waits", () => {
    const board = mockBoard(now);
    board.卡 = board.卡.filter((card) => card.状态 !== "等你");
    const { container } = panel(board, "closed");
    const dock = container.querySelector(".bt-dock")!;
    expect(dock.className).not.toContain("has-wait");
    expect(text(dock.querySelector(".bt-dock-num"))).toBe("5");
  });

  it("number strip filters by one status and toggles off", () => {
    const { container } = panel();
    const nums = [...container.querySelectorAll(".bt-num")];
    expect(nums.map((n) => text(n))).toEqual(["3等你", "2想法", "3进行中", "5待办"]);
    click(nums[0]);
    const titles = () => [...container.querySelectorAll(".bt-card-title")].map((n) => text(n));
    expect(titles().sort()).toEqual(["掉率表要再核一遍", "手机端字太小", "离火符特效验收"].sort());
    expect(titles()).toHaveLength(3);
    click(nums[0]);
    expect(titles().length).toBeGreaterThan(5);
  });

  it("category tabs filter too", () => {
    const { container } = panel();
    const tab = [...container.querySelectorAll(".bt-cat-tab")].find((n) => text(n.querySelector("b")) === "BUG")!;
    click(tab);
    expect([...container.querySelectorAll(".bt-card-title")].map((n) => text(n)).sort()).toEqual(["战斗里伤害数字偶尔不显示", "存档读取后背包错位"].sort());
  });

  it("project view: window without cards is a grey row, no-window-no-card is hidden, 未分线 collects unknown lines", () => {
    const board = mockBoard(now);
    board.窗口 = [...(board.窗口 ?? []), { 项目: "九幽夜巡", 线: "美术", tty: "t9", 干活: false }];
    const { container } = panel(board);
    const names = (project: string) => [...container.querySelectorAll(`section[aria-label="${project}"] .bt-line`)].map((n) => text(n.querySelector("strong")));
    expect(names("不渡")).toEqual(["特效", "总装", "未分线"]);
    // 永夜挽歌 has a window on 战斗 and cards on 数值 (no window)
    expect(names("永夜挽歌")).toEqual(["战斗", "数值"]);
    const idle = container.querySelector('section[aria-label="九幽夜巡"] .bt-line')!;
    expect(idle.className).toContain("is-idle");
    expect(text(idle)).toContain("开着窗口，没有任务");
    expect(text(idle.querySelector(".bt-btn"))).toBe("切过去");
    // a project with neither windows nor unfinished cards is not drawn
    expect(container.querySelector('section[aria-label="自走棋"]')).not.toBeNull();
    board.卡 = board.卡.filter((card) => card.项目 !== "自走棋");
    cleanup();
    const again = panel(board);
    expect(again.container.querySelector('section[aria-label="自走棋"]')).toBeNull();
    // 想法 and 已完成 are separate groups at the bottom, folded
    const folded = [...again.container.querySelectorAll(".bt-project--folded")];
    expect(folded.map((n) => text(n.querySelector(".bt-project-head")))).toEqual(["想法2", "已完成2"]);
    expect(folded[0].querySelector(".bt-cards")).toBeNull();
    click(folded[0].querySelector(".bt-project-head"));
    expect(folded[0].querySelectorAll(".bt-card")).toHaveLength(2);
  });

  it("line buttons: working window gets 切过去, closed line gets 开窗办 with the 项目/线 argument", async () => {
    const { container } = panel();
    const line = (project: string, name: string) => [...container.querySelectorAll(`section[aria-label="${project}"] .bt-line`)].find((n) => text(n.querySelector("strong")) === name)!;
    expect(line("不渡", "特效").querySelector(".bt-dot--working")).not.toBeNull();
    expect(text(line("不渡", "特效"))).toContain("干活中 · 2 张");
    expect(line("永夜挽歌", "数值").querySelector(".bt-dot--closed")).not.toBeNull();
    expect(text(line("永夜挽歌", "数值"))).toContain("没开窗 · 1 张");
    click(line("永夜挽歌", "数值").querySelector(".bt-line-head .bt-btn"));
    await waitFor(() => expect(bridge.runBoardAction).toHaveBeenCalledWith("开窗办", ["--线", "永夜挽歌/数值"]));
    click(line("不渡", "特效").querySelector(".bt-line-head .bt-btn"));
    await waitFor(() => expect(bridge.runBoardAction).toHaveBeenCalledWith("切过去", ["--线", "不渡/特效"]));
  });

  it("可派 = false cards have no tick box and no send button; sent cards say 已派", () => {
    const { container } = panel();
    const card = (title: string) => [...container.querySelectorAll(".bt-card")].find((n) => text(n.querySelector(".bt-card-title")) === title)!;
    const blocked = card("离火符特效验收");
    expect(blocked.querySelector("input[type=checkbox]")).toBeNull();
    expect(blocked.querySelector(".bt-btn")).toBeNull();
    const sent = card("第三段地面贴图重画");
    expect(text(sent.querySelector(".bt-sent"))).toBe("已派 · 12 分钟前");
    expect(sent.querySelector(".bt-btn")).toBeNull();
    const normal = card("存档读取后背包错位");
    expect(normal.querySelector("input[type=checkbox]")).not.toBeNull();
    expect(text(normal.querySelector(".bt-btn"))).toBe("派出去");
  });

  it("ticking a card shows the bottom bar; sending to the command desk closes the drawer and clears the ticks", async () => {
    const { container } = panel();
    expect(container.querySelector(".bt-bar")).toBeNull();
    const boxes = () => [...container.querySelectorAll<HTMLInputElement>(".bt-card input[type=checkbox]")];
    click(boxes()[0]);
    click(boxes()[1]);
    expect(text(container.querySelector(".bt-bar > span"))).toBe("已选 2 张");
    click(container.querySelector(".bt-send"));
    await waitFor(() => expect(bridge.runBoardAction).toHaveBeenCalledTimes(1));
    const [action, args] = bridge.runBoardAction.mock.calls[0];
    expect(action).toBe("给指挥台");
    expect(args).toHaveLength(4);
    expect(args.filter((_: string, index: number) => index % 2 === 0)).toEqual(["--卡", "--卡"]);
    await waitFor(() => expect(drawerState(container)).toBe("closed"));
    expect(text(container.querySelector(".ep-notice"))).toBe("已发给指挥台");
    // opened again nothing is ticked any more
    click(container.querySelector(".bt-dock"));
    expect(container.querySelector(".bt-bar")).toBeNull();
  });

  it("a failed send stays on the task page and keeps the ticks", async () => {
    bridge.runBoardAction.mockResolvedValue({ ok: false, msg: "指挥台开不起来" });
    const { container } = panel();
    click(container.querySelector(".bt-card input[type=checkbox]"));
    click(container.querySelector(".bt-send"));
    await waitFor(() => expect(text(container.querySelector(".ep-notice"))).toBe("指挥台开不起来"));
    expect(container.querySelector(".bt-bar")).not.toBeNull();
    expect(drawerState(container)).toBe("half");
  });

  it("calendar view shows the week strip and the day's cards; list view searches", () => {
    const { container } = panel();
    click([...container.querySelectorAll(".bt-view")].find((n) => text(n) === "日历")!);
    expect(container.querySelectorAll(".bt-day")).toHaveLength(7);
    expect(text(container.querySelector(".bt-day.is-on b"))).toBe("27");
    click([...container.querySelectorAll(".bt-view")].find((n) => text(n) === "清单")!);
    const input = container.querySelector<HTMLInputElement>(".bt-search input")!;
    fireEvent.change(input, { target: { value: "离火符" } });
    expect([...container.querySelectorAll(".bt-card-title")].map((n) => text(n))).toEqual(["离火符特效验收"]);
  });
});
