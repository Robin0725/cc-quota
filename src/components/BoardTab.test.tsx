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

const row = (container: HTMLElement, name: string) => container.querySelector(`section.bt-row[aria-label="${name}"]`)!;
const box = (container: HTMLElement, name: string) => row(container, name).querySelector<HTMLInputElement>("input[type=checkbox]")!;
const launchButton = (container: HTMLElement) => container.querySelector<HTMLButtonElement>(".bt-launch")!;

describe("task drawer", () => {
  beforeEach(() => {
    window.localStorage.removeItem("cc-quota.board.launch-agent");
    bridge.runBoardAction.mockReset().mockResolvedValue({ ok: true, msg: "已启动 2 个指挥台" });
    bridge.fetchBoard.mockReset().mockResolvedValue({ data: mockBoard(now), scriptMissing: false, runFailed: false });
  });
  afterEach(cleanup);

  it("quota page stays put; the dock opens the drawer, the handle and buttons move it between half, full and closed", () => {
    const { container } = panel(mockBoard(now), "closed");
    expect(container.querySelector(".ep-rows")).not.toBeNull();
    expect(drawerState(container)).toBe("closed");
    const dock = container.querySelector(".bt-dock")!;
    click(dock);
    expect(drawerState(container)).toBe("half");
    const grab = container.querySelector(".bt-grab")!;
    fireEvent.pointerDown(grab, { clientY: 300 });
    fireEvent.pointerUp(grab, { clientY: 200 });
    expect(drawerState(container)).toBe("full");
    click(container.querySelector(".bt-head .bt-icon"));
    expect(drawerState(container)).toBe("half");
    click(container.querySelector(`.bt-head .bt-icon[aria-label="收起"]`));
    expect(drawerState(container)).toBe("closed");
  });

  it("the dock shows the todo total, projects and doing, red wait count, and a button that only opens the drawer", () => {
    const { container } = panel(mockBoard(now), "closed");
    const dock = container.querySelector(".bt-dock")!;
    expect(text(dock.querySelector(".bt-dock-num"))).toBe("9");
    expect(text(dock.querySelector(".bt-dock-l"))).toBe("9 条待办 · 等你 3 ›");
    expect(text(dock.querySelector(".bt-dock-wait"))).toBe("等你 3");
    expect(text(dock.querySelector(".bt-dock-go"))).toBe("▶ 启动总指挥台");
    click(dock.querySelector(".bt-dock-go"));
    expect(drawerState(container)).toBe("half");
    expect(bridge.runBoardAction).not.toHaveBeenCalled();
  });

  it("the dock shows no wait text when nothing waits", () => {
    const board = mockBoard(now);
    board.卡 = board.卡.filter((card) => card.状态 !== "等你");
    const { container } = panel(board, "closed");
    expect(container.querySelector(".bt-dock-wait")).toBeNull();
    expect(container.querySelector(".bt-dock")!.className).not.toContain("has-wait");
  });

  it("rows: counts, paused project unticked, empty project disabled, desk tag", () => {
    const { container } = panel();
    const names = [...container.querySelectorAll(".bt-row:not(.bt-row--wait):not(.bt-row--notice)")].map((n) => text(n.querySelector(".bt-row-name")));
    expect(names).toEqual(["不渡", "永夜挽歌", "僵尸列车", "自走棋", "九幽夜巡（暂停）", "工具间"]);
    expect(text(row(container, "不渡").querySelector(".bt-row-num"))).toBe("3");
    expect(box(container, "不渡").checked).toBe(true);
    expect(box(container, "九幽夜巡").checked).toBe(false);
    expect(box(container, "九幽夜巡").disabled).toBe(false);
    expect(box(container, "工具间").disabled).toBe(true);
    expect(box(container, "工具间").checked).toBe(false);
    expect(row(container, "工具间").className).toContain("is-empty");
    expect(text(row(container, "工具间").querySelector(".bt-tag--desk"))).toBe("指挥台开着");
    expect(row(container, "不渡").querySelector(".bt-tag--desk")).toBeNull();
  });

  it("the big button counts fresh cards of ticked projects and follows the ticks", () => {
    const { container } = panel();
    // 不渡 2 (one in progress) + 永夜挽歌 2 + 僵尸列车 1 + 自走棋 2
    expect(text(launchButton(container))).toBe("▶ 启动总指挥台 · 交 7 条（4 个项目）");
    click(box(container, "永夜挽歌"));
    expect(text(launchButton(container))).toBe("▶ 启动总指挥台 · 交 5 条（3 个项目）");
    click(box(container, "九幽夜巡"));
    expect(text(launchButton(container))).toBe("▶ 启动总指挥台 · 交 6 条（4 个项目）");
  });

  it("nothing ticked disables the button", () => {
    const { container } = panel();
    for (const name of ["不渡", "永夜挽歌", "僵尸列车", "自走棋"]) click(box(container, name));
    expect(launchButton(container).disabled).toBe(true);
    expect(text(launchButton(container))).toBe("▶ 启动总指挥台 · 交 0 条（0 个项目）");
  });

  it("launching passes the ticked projects, shows the notice and closes the drawer", async () => {
    const { container } = panel();
    click(box(container, "自走棋"));
    click(launchButton(container));
    await waitFor(() => expect(bridge.runBoardAction).toHaveBeenCalledWith("启动", ["--项目", "不渡", "永夜挽歌", "僵尸列车"]));
    await waitFor(() => expect(drawerState(container)).toBe("closed"));
    expect(text(container.querySelector(".ep-notice"))).toBe("已启动 2 个指挥台");
    await waitFor(() => expect(bridge.fetchBoard).toHaveBeenCalled());
  });

  it("Codex selection reaches the dispatch command and only changes future launches", async () => {
    const { container } = panel();
    const options = [...container.querySelectorAll<HTMLButtonElement>(".bt-launch-mode button")];
    expect(options.map((button) => [button.textContent, button.getAttribute("aria-pressed")])).toEqual([["Claude", "true"], ["Codex", "false"]]);
    click(options[1]);
    expect(options[1].getAttribute("aria-pressed")).toBe("true");
    click(launchButton(container));
    await waitFor(() => expect(bridge.runBoardAction).toHaveBeenCalledWith("启动", ["--用", "codex", "--项目", "不渡", "永夜挽歌", "僵尸列车", "自走棋"]));
  });

  it("remembers the selected agent after the drawer and app remount", () => {
    const first = panel();
    const buttons = first.container.querySelectorAll<HTMLButtonElement>(".bt-launch-mode button");
    click(buttons[1]);
    expect(window.localStorage.getItem("cc-quota.board.launch-agent")).toBe("codex");
    click(first.container.querySelector(`.bt-head .bt-icon[aria-label="收起"]`));
    click(first.container.querySelector(".bt-dock"));
    expect(buttons[1].getAttribute("aria-pressed")).toBe("true");
    first.unmount();
    const second = panel();
    expect(second.container.querySelectorAll<HTMLButtonElement>(".bt-launch-mode button")[1].getAttribute("aria-pressed")).toBe("true");
    click(second.container.querySelectorAll(".bt-launch-mode button")[0]);
    expect(window.localStorage.getItem("cc-quota.board.launch-agent")).toBe("claude");
  });

  it("a failed launch keeps the drawer open", async () => {
    bridge.runBoardAction.mockResolvedValue({ ok: false, msg: "指挥台开不起来" });
    const { container } = panel();
    click(launchButton(container));
    await waitFor(() => expect(text(container.querySelector(".ep-notice"))).toBe("指挥台开不起来"));
    expect(drawerState(container)).toBe("half");
  });

  it("the arrow lists a project's todo cards with line, date and the in-progress tag", () => {
    const { container } = panel();
    expect(row(container, "不渡").querySelector(".bt-items")).toBeNull();
    click(row(container, "不渡").querySelector(".bt-caret"));
    const items = [...row(container, "不渡").querySelectorAll(".bt-item")];
    expect(items).toHaveLength(3);
    expect(text(items[0].querySelector(".bt-item-title"))).toBe("存档读取后背包错位");
    expect(text(items[0].querySelector(".bt-item-meta"))).toMatch(/^总装 · \d\d\/\d\d$/);
    expect(text(items[0].querySelector(".bt-tag--doing"))).toBe("在办");
    expect(items[1].querySelector(".bt-tag--doing")).toBeNull();
    expect(box(container, "不渡").checked).toBe(true);
  });

  it("the wait row is look-only: titles, no tick box", () => {
    const { container } = panel();
    const wait = container.querySelector(".bt-row--wait")!;
    expect(text(wait.querySelector(".bt-row-name"))).toBe("等你拍板 3");
    expect(text(wait.querySelector(".bt-wait-hint"))).toBe("要你自己点");
    expect(wait.querySelector("input")).toBeNull();
    click(wait.querySelector(".bt-caret"));
    expect([...wait.querySelectorAll(".bt-item-title")].map((n) => text(n))).toEqual(["离火符特效验收", "掉率表要再核一遍", "手机端按钮尺寸拍板"]);
  });

  it("no wait row without wait cards; the refresh button asks for fresh data; missed files show in the foot", async () => {
    const board = mockBoard(now);
    board.卡 = board.卡.filter((card) => card.状态 !== "等你");
    board.漏读 = ["a.md", "b.md"];
    const { container } = panel(board);
    expect(container.querySelector(".bt-row--wait")).toBeNull();
    expect(text(container.querySelector(".bt-missed"))).toBe("漏读 2");
    click(container.querySelector(".bt-refresh"));
    await waitFor(() => expect(bridge.fetchBoard).toHaveBeenCalledWith(true));
  });

  it("notices sit in their own greyed row, are not counted, and 知道了 closes that one card", async () => {
    const { container } = panel();
    const section = container.querySelector(".bt-row--notice")!;
    expect(text(section.querySelector(".bt-row-name"))).toBe("知会 2");
    expect(text(container.querySelector(".bt-dock-num"))).toBe("9");
    click(section.querySelector(".bt-caret"));
    click(section.querySelector(".bt-ack"));
    await waitFor(() => expect(bridge.runBoardAction).toHaveBeenCalledWith("知道了", ["/Users/robin/Documents/工具间/线页.md"]));
    await waitFor(() => expect(bridge.fetchBoard).toHaveBeenCalledWith(true));
  });
});
