import { describe, expect, it } from "vitest";
import { mockMachineStatus, mockMachineStatusAlert } from "./bridge";
import { dangerHeightPercent, dangerTier, diskDangerFromFree, memoryDanger, orbMachineSummary, formatElapsed, formatGigabytes, formatProcessMemory, machineSectionHeight, mergeMachineStatus, orbBadge, unityKindLabel, visibleUnityRows } from "./machine";
import type { MachineStatus, UnityProcess } from "../types";

const unity = (pid: number, kind: UnityProcess["kind"] = "editor", elapsedSeconds = 60): UnityProcess => ({
  pid, project: "不渡", kind, method: kind === "build" ? "BuildMac" : null, elapsedSeconds, memoryBytes: 1e9,
});

describe("this Mac status", () => {
  it("keeps the last reading for any probe that failed", () => {
    const previous = mockMachineStatus();
    const merged = mergeMachineStatus(previous, { memoryUsedPercent: 40, disk: null, unity: null });
    expect(merged.memoryUsedPercent).toBe(40);
    expect(merged.disk).toEqual(previous.disk);
    expect(merged.unity).toEqual(previous.unity);
  });

  it("badges Unity count, turns red on pressure, and shows ! with no Unity", () => {
    expect(orbBadge(mockMachineStatus())).toEqual({ label: "U2", alert: false, count: 2 });
    expect(orbBadge(mockMachineStatusAlert())).toEqual({ label: "U2", alert: true, count: 2 });
    expect(orbBadge({ ...mockMachineStatusAlert(), unity: [] })).toEqual({ label: "!", alert: true, count: 0 });
    expect(orbBadge({ memoryUsedPercent: 85, disk: { freeBytes: 30e9, totalBytes: 460e9 }, unity: [] })).toBeNull();
    expect(orbBadge(null)).toBeNull();
  });

  it("formats sizes, durations and kinds", () => {
    expect(formatGigabytes(68e9)).toBe("68 GB");
    expect(formatGigabytes(7.25e9)).toBe("7.3 GB");
    expect(formatProcessMemory(3.1e9)).toBe("3.1 GB");
    expect(formatProcessMemory(850e6)).toBe("850 MB");
    expect(formatElapsed(12 * 60, "zh-CN")).toBe("12 分");
    expect(formatElapsed(3725, "zh-CN")).toBe("1 小时 2 分");
    expect(formatElapsed(42, "en")).toBe("42s");
    expect(unityKindLabel(unity(1, "build"), "zh-CN")).toBe("打包「BuildMac」");
    expect(unityKindLabel(unity(1, "script"), "zh-CN")).toBe("后台跑脚本");
    expect(unityKindLabel(unity(1, "editor"), "en")).toBe("editor");
  });

  it("lists at most four rows, builds first, and folds the rest", () => {
    const status: MachineStatus = { memoryUsedPercent: 50, disk: null, unity: [unity(1), unity(2, "script"), unity(3), unity(4, "build"), unity(5), unity(6)] };
    const { rows, hidden } = visibleUnityRows(status);
    expect(rows.map((item) => item.pid)).toEqual([4, 2, 1, 3]);
    expect(hidden).toBe(2);
  });

  it("grows the panel by a fixed amount per visible line", () => {
    const none: MachineStatus = { memoryUsedPercent: 50, disk: null, unity: [] };
    const base = machineSectionHeight(none);
    expect(machineSectionHeight(null)).toBe(base);
    expect(machineSectionHeight(mockMachineStatus())).toBe(base + 2 + 2 * 14);
    const many: MachineStatus = { ...none, unity: [1, 2, 3, 4, 5, 6].map((pid) => unity(pid)) };
    expect(machineSectionHeight(many)).toBe(base + 2 + 5 * 14);
  });
});

describe("orb danger rails", () => {
  const T = 460e9;
  it("maps free disk space piecewise at every boundary", () => {
    expect(diskDangerFromFree(50e9, T)).toBe(70);
    expect(diskDangerFromFree(40e9, T)).toBeCloseTo(75);
    expect(diskDangerFromFree(30e9, T)).toBe(80);
    expect(diskDangerFromFree(22.5e9, T)).toBeCloseTo(85);
    expect(diskDangerFromFree(15e9, T)).toBe(90);
    expect(diskDangerFromFree(10e9, T)).toBeCloseTo(95);
    expect(diskDangerFromFree(5e9, T)).toBe(100);
    expect(diskDangerFromFree(1e9, T)).toBe(100);
  });
  it("keeps healthy disks below 70, scaled by used share", () => {
    expect(diskDangerFromFree(61e9, T)).toBeLessThan(70);
    expect(diskDangerFromFree(61e9, T)).toBeGreaterThan(65);
    expect(diskDangerFromFree(50.0001e9, T)).toBeLessThan(70);
    expect(diskDangerFromFree(460e9, T)).toBe(0);
    expect(diskDangerFromFree(230e9, T)).toBeCloseTo((70 * 0.5) / (1 - 50 / 460), 5);
  });
  it("draws 0-70 in the bottom 40% and 70-100 in the top 60%", () => {
    expect(dangerHeightPercent(0)).toBe(0);
    expect(dangerHeightPercent(70)).toBeCloseTo(40);
    expect(dangerHeightPercent(80)).toBeCloseTo(60);
    expect(dangerHeightPercent(90)).toBeCloseTo(80);
    expect(dangerHeightPercent(100)).toBeCloseTo(100);
    expect(dangerHeightPercent(140)).toBeCloseTo(100);
  });
  it("picks tiers at 70 / 80 / 90", () => {
    expect([69.9, 70, 79.9, 80, 89.9, 90, 100].map(dangerTier)).toEqual(["calm", "yellow", "yellow", "orange", "orange", "red", "red"]);
  });
  it("uses memory pressure directly and stays empty without data", () => {
    expect(memoryDanger({ memoryUsedPercent: 46, disk: null, unity: null })).toBe(46);
    expect(memoryDanger(null)).toBeNull();
    expect(memoryDanger({ memoryUsedPercent: null, disk: null, unity: null })).toBeNull();
  });
  it("spells out the real numbers in both languages", () => {
    const status: MachineStatus = { memoryUsedPercent: 46, disk: { freeBytes: 61e9, totalBytes: T }, unity: [] };
    expect(orbMachineSummary(status, "zh-CN")).toBe("内存 46% · 硬盘剩 61 G");
    expect(orbMachineSummary(status, "en")).toBe("Memory 46% · Disk 61 G free");
    expect(orbMachineSummary(null, "zh-CN")).toBe("");
  });
});
