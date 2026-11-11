// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { mockBackgroundWindows, mockClaudeWindows } from "./bridge";
import { bgGroups, bgRecentText, bgSilentSince, isBeforeIdle, stateText, windowKind, DURATION_TIERS, durationTier, edgeModeOf, formatRunTime, groupByProject, isLongRunning, nextEdgeMode, readWindowsSort, writeWindowsSort, clampStripSize, compactWindowSize, dotsPerRow, focusMessage, formatWaitMinutes, listRowCount, machineJobsText, orbBoxSize, readOrbSize, readStripSize, readWindowsMode, shortStateText, sortWindows, stripLayout, windowLabel, windowsSummary, WINDOWS_MODE_KEY, STRIP_SIZE_KEY, writeOrbSize, writeStripSize, writeWindowsMode } from "./windows";
import type { ClaudeWindow } from "../types";

const now = 1_790_000_000;
const win = (tty: string, state: ClaudeWindow["state"], since: number | null, name = tty, extra: Partial<ClaudeWindow> = {}): ClaudeWindow => ({ tty, pid: 1, name, state, since, background: 0, external: null, lastPrompt: null, ...extra });

describe("Claude windows", () => {
  afterEach(() => window.localStorage.clear());

  it("sorts 等你 → 要批准 → 空闲 → 后台 → 干活, longest wait first within a state", () => {
    const sorted = sortWindows([
      win("a", "idle", null, "甲"),
      win("b", "working", now - 60),
      win("c", "needsYou", now - 30),
      win("d", "approval", now - 10),
      win("e", "needsYou", now - 600),
      win("f", "working", now - 900),
      win("g", "idle", now - 5, "乙"),
      win("h", "external", now - 5, "h", { external: "出图" }),
      win("i", "external", now - 50, "i", { external: "Unity" }),
    ]);
    expect(sorted.map((item) => item.tty)).toEqual(["e", "c", "d", "g", "a", "i", "h", "f", "b"]);
  });

  it("ranks 等你 → 后台断了 → 后台没动静 → 等批准 → 空闲 → 后台 → 干活, and counts alerts as 等你", () => {
    const sorted = sortWindows([
      win("w", "working", now - 60),
      win("ok", "external", now - 60, "ok", { external: "出图", bgHealth: "ok" }),
      win("idle", "idle", null),
      win("ap", "approval", now - 5),
      win("quiet", "external", now - 600, "quiet", { external: "子代理", bgHealth: "quiet" }),
      win("gone", "external", now - 100, "gone", { external: "Codex", bgHealth: "gone" }),
      win("you", "needsYou", now - 10),
    ]);
    expect(sorted.map((item) => item.tty)).toEqual(["you", "gone", "quiet", "ap", "idle", "ok", "w"]);
    expect(windowsSummary(sorted, "zh-CN")).toBe("等你 3");
    expect(windowsSummary(sorted.filter((item) => item.tty !== "you" && item.tty !== "gone" && item.tty !== "quiet"), "zh-CN")).toBe("等批准 1");
    const quiet = sorted[2];
    const gone = sorted[1];
    expect(stateText(quiet, "zh-CN")).toBe("后台没动静");
    expect(stateText(gone, "zh-CN")).toBe("后台断了");
    expect(stateText(quiet, "en")).toBe("bg quiet");
    expect(stateText(gone, "en")).toBe("bg lost");
    expect(stateText(sorted[5], "zh-CN")).toBe("后台·出图");
    expect(shortStateText(quiet, "zh-CN")).toBe("没动静");
    expect(shortStateText(gone, "zh-CN")).toBe("断了");
    expect(isBeforeIdle(quiet)).toBe(true);
    expect(isBeforeIdle(sorted[5])).toBe(false);
  });

  it("groups background jobs, flags the silent ones and reports the newest sign of life", () => {
    const jobs = [
      { kind: "子代理" as const, since: now - 2400, lastActive: now - 1080, health: "quiet" as const },
      { kind: "子代理" as const, since: now - 600, lastActive: now - 30, health: "ok" as const },
      { kind: "命令" as const, since: now - 600, lastActive: now - 200, health: "ok" as const },
    ];
    expect(bgGroups(jobs, now, "zh-CN")).toEqual([
      { label: "子代理×2", kind: "子代理", count: 2, quietFor: "18分" },
      { label: "命令", kind: "命令", count: 1, quietFor: null },
    ]);
    expect(bgRecentText(jobs, now, "zh-CN")).toBe("最近 刚动过");
    expect(bgRecentText([{ ...jobs[2], lastActive: now - 180 }], now, "zh-CN")).toBe("最近 3分前动过");
    expect(bgRecentText([jobs[0]], now, "zh-CN")).toBeUndefined();
    expect(bgSilentSince(win("q", "external", now - 2400, "q", { bgHealth: "quiet", jobs }), )).toBe(now - 1080);
    expect(mockBackgroundWindows(now).map((item) => windowKind(item))).toEqual(["external", "external", "bgQuiet", "bgGone"]);
  });

  it("groups by project in rank order with unmatched last, and remembers the sort", () => {
    const groups = groupByProject([
      win("a", "working", now, "a", { project: null }),
      win("b", "working", now, "b", { project: "后", projectRank: 2 }),
      win("c", "idle", null, "c", { project: "先", projectRank: 0 }),
      win("d", "needsYou", now, "d", { project: "先", projectRank: 0 }),
    ]);
    expect(groups.map((g) => [g.project, g.windows.map((x) => x.tty)])).toEqual([["先", ["d", "c"]], ["后", ["b"]], [null, ["a"]]]);
    expect(readWindowsSort()).toBe("state");
    writeWindowsSort("project");
    expect(readWindowsSort()).toBe("project");
  });

  it("puts each project's 总指挥台 first in its group, whatever its state", () => {
    const groups = groupByProject([
      win("a", "needsYou", now, "射箭", { project: "工厂", projectRank: 0 }),
      win("b", "idle", null, "总指挥", { project: "工厂", projectRank: 0, lead: true }),
      win("c", "working", now, "总指挥", { project: "工厂", projectRank: 0 }),
      win("d", "working", now, "总装", { project: "列车", projectRank: 1 }),
    ]);
    expect(groups.map((g) => g.windows.map((x) => x.tty))).toEqual([["b", "a", "c"], ["d"]]);
  });

  it("does not mutate the input and is stable by name for ties", () => {
    const input = [win("x", "idle", null, "b"), win("y", "idle", null, "a")];
    expect(sortWindows(input).map((item) => item.name)).toEqual(["a", "b"]);
    expect(input[0].tty).toBe("x");
  });

  it("formats minutes and the hover label, including background and external detail", () => {
    expect(formatWaitMinutes(now - 180, now, "zh-CN")).toBe("3分");
    expect(formatWaitMinutes(now - 59, now, "zh-CN")).toBe("刚刚");
    expect(formatWaitMinutes(now - 3 * 3600, now, "zh-CN")).toBe("3小时");
    expect(formatWaitMinutes(now - 180, now, "en")).toBe("3m");
    expect(formatWaitMinutes(now + 50, now, "en")).toBe("now");
    expect(formatWaitMinutes(null, now, "zh-CN")).toBeNull();
    expect(windowLabel(win("t", "needsYou", now - 180, "总装"), now, "zh-CN")).toBe("总装 · 等你 · 3分");
    expect(windowLabel(win("t", "approval", now - 180, "宫殿", { background: 1 }), now, "zh-CN")).toBe("宫殿 · 等批准 · 后台 1");
    expect(windowLabel(win("t", "idle", null, "角色设定"), now, "zh-CN")).toBe("角色设定 · 空闲");
    const external = win("t", "external", now - 600, "夜巡", { external: "出图", background: 4 });
    expect(windowLabel(external, now, "zh-CN")).toBe("夜巡 · 后台·出图 · 10分 · 后台 4");
    expect(shortStateText(external, "zh-CN")).toBe("出图");
  });

  it("tags Codex windows in the label; Claude and old payloads without agent stay untagged", () => {
    expect(windowLabel(win("t", "working", now - 120, "Boss美术", { agent: "codex" }), now, "zh-CN")).toBe("Codex · Boss美术 · 干活 · 2分");
    expect(windowLabel(win("t", "idle", null, "不渡", { agent: "claude" }), now, "zh-CN")).toBe("不渡 · 空闲");
    expect(windowLabel(win("t", "idle", null, "不渡"), now, "zh-CN")).toBe("不渡 · 空闲");
  });

  it("summarises the most urgent state and the machine-wide jobs", () => {
    expect(windowsSummary(mockClaudeWindows(now), "zh-CN")).toBe("等你 2");
    expect(windowsSummary([win("a", "external", now, "a", { external: "Kimi" }), win("b", "idle", null)], "zh-CN")).toBe("后台 1");
    expect(windowsSummary([], "zh-CN")).toBe("");
    expect(machineJobsText({ unity: 1, codex: 2 }, "zh-CN")).toBe("全机后台：Unity 1 · Codex 2");
    expect(machineJobsText({ unity: 0, codex: 0 }, "zh-CN")).toBeNull();
    expect(machineJobsText(null, "zh-CN")).toBeNull();
  });

  it("sizes the strip from fixed line heights, or the dragged size with scrolling", () => {
    const nine = mockClaudeWindows(now);
    expect(dotsPerRow(124)).toBe(7);
    expect(dotsPerRow(96)).toBe(5);
    expect(stripLayout([], "dots", false, true, null)).toBeNull();
    expect(compactWindowSize(100, null)).toEqual({ width: 100, height: 100 });
    // 2 rows of dots: 11 chrome + 10+5+10 + 15 machine + 16 footer.
    expect(stripLayout(nine, "dots", false, true, null)).toEqual({ width: 124, height: 67, scrolls: false });
    expect(stripLayout(nine, "dots", false, false, null)?.height).toBe(52);
    expect(listRowCount(nine, false)).toBe(8);
    expect(listRowCount(nine, true)).toBe(10);
    expect(stripLayout(nine, "list", false, true, null)?.height).toBe(11 + 8 * 15 + 15 + 16);
    expect(stripLayout(nine, "list", true, true, { width: 150, height: 96 })).toEqual({ width: 150, height: 96, scrolls: true });
    expect(stripLayout(nine.slice(0, 1), "dots", false, false, { width: 200, height: 90 })?.scrolls).toBe(false);
    expect(compactWindowSize(100, { width: 124, height: 67, scrolls: false })).toEqual({ width: 130, height: 167 });
    expect(compactWindowSize(125, { width: 96, height: 40, scrolls: false })).toEqual({ width: 125, height: 165 });
    expect(clampStripSize({ width: 10, height: 5000 })).toEqual({ width: 96, height: 720 });
  });

  it("remembers the mode, orb size and strip size", () => {
    expect(readWindowsMode()).toBe("dots");
    writeWindowsMode("list");
    expect(window.localStorage.getItem(WINDOWS_MODE_KEY)).toBe("list");
    expect(readWindowsMode()).toBe("list");
    window.localStorage.setItem(WINDOWS_MODE_KEY, "garbage");
    expect(readWindowsMode()).toBe("dots");
    expect(readOrbSize()).toBe("medium");
    writeOrbSize("large");
    expect(readOrbSize()).toBe("large");
    expect([orbBoxSize("small"), orbBoxSize("medium"), orbBoxSize("large")]).toEqual([80, 100, 125]);
    expect(readStripSize()).toBeNull();
    writeStripSize({ width: 200, height: 150 });
    expect(readStripSize()).toEqual({ width: 200, height: 150 });
    window.localStorage.setItem(STRIP_SIZE_KEY, "{bad json");
    expect(readStripSize()).toBeNull();
    writeStripSize(null);
    expect(window.localStorage.getItem(STRIP_SIZE_KEY)).toBeNull();
  });

  it("explains failed tab switches", () => {
    expect(focusMessage("ok", "zh-CN")).toBeNull();
    expect(focusMessage("denied", "zh-CN")).toBe("需允许控制终端");
    expect(focusMessage("notfound", "en")).toBe("Not a Terminal tab");
    expect(focusMessage("failed", "zh-CN")).toBe("切换失败");
  });
});

describe("run-time emphasis", () => {
  const min = (m: number) => now - m * 60;
  it("tiers start at 15 / 30 / 60 / 120 minutes", () => {
    expect(DURATION_TIERS.map((item) => item.minutes)).toEqual([15, 30, 60, 120]);
    const tier = (m: number, state: ClaudeWindow["state"] = "working") => durationTier(state, min(m), now);
    expect([0, 14, 15, 29, 30, 59, 60, 119, 120, 600].map((m) => tier(m))).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
    expect(durationTier("working", now - 15 * 60 + 1, now)).toBe(0);
  });
  it("applies to the four busy states only", () => {
    for (const state of ["working", "external", "needsYou", "approval"] as const) expect(durationTier(state, min(200), now)).toBe(4);
    expect(durationTier("idle", min(200), now)).toBe(0);
    expect(durationTier("working", null, now)).toBe(0);
  });
  it("tints get denser with each tier, on both themes", () => {
    for (const key of ["light", "dark"] as const) {
      const alphas = DURATION_TIERS.map((item) => item[key]);
      expect([...alphas].sort((a, b) => a - b)).toEqual(alphas);
      expect(alphas[alphas.length - 1]).toBeLessThanOrEqual(0.3);
    }
  });
  it("formats 47分 / 1时20分 / 12时, amber from one hour", () => {
    expect(formatRunTime(min(47), now, "zh-CN")).toBe("47分");
    expect(formatRunTime(min(59), now, "zh-CN")).toBe("59分");
    expect(formatRunTime(min(60), now, "zh-CN")).toBe("1时");
    expect(formatRunTime(min(80), now, "zh-CN")).toBe("1时20分");
    expect(formatRunTime(min(9 * 60 + 59), now, "zh-CN")).toBe("9时59分");
    expect(formatRunTime(min(10 * 60 + 30), now, "zh-CN")).toBe("10时");
    expect(formatRunTime(min(12 * 60), now, "zh-CN")).toBe("12时");
    expect(formatRunTime(min(80), now, "en")).toBe("1h20m");
    expect(formatRunTime(null, now, "zh-CN")).toBeNull();
    expect(isLongRunning("working", min(59), now)).toBe(false);
    expect(isLongRunning("working", min(60), now)).toBe(true);
    expect(isLongRunning("idle", min(600), now)).toBe(false);
  });
  it("sidebar mode cycles slide → pin → window → slide", () => {
    expect(edgeModeOf(false, false)).toBe("slide");
    expect(edgeModeOf(true, false)).toBe("pin");
    expect(edgeModeOf(true, true)).toBe("window");
    expect(nextEdgeMode("slide")).toBe("pin");
    expect(nextEdgeMode("pin")).toBe("window");
    expect(nextEdgeMode("window")).toBe("slide");
  });
});

it("keeps an unrecognised Codex visible without idle folding or a duration", () => {
  const unknown = win("ttys050", "unknown", null, "工具间", { agent: "codex" });
  expect(stateText(unknown, "zh-CN")).toBe("未识别");
  expect(stateText(unknown, "en")).toBe("unknown");
  expect(windowsSummary([unknown], "zh-CN")).toBe("未识别 1");
  expect(listRowCount([unknown], false)).toBe(1);
  expect(durationTier("unknown", now - 9000, now)).toBe(0);
});
