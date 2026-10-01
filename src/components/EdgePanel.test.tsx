// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { EdgePanel } from "./EdgePanel";
import { mockClaudeWindowsReport, mockProviderDescriptors, mockProviderSnapshots, mockQuotaExtras } from "../lib/bridge";

const now = 1_790_000_000;

describe("EdgePanel", () => {
  afterEach(cleanup);

  it("lists every window in urgency order with background, external detail and last instruction", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    expect(container.querySelector(".ep-header strong")?.textContent).toBe("终端 9 · 等你 2");
    const rows = [...container.querySelectorAll(".ep-row")];
    expect(rows).toHaveLength(9);
    expect(rows[0].querySelector("strong")?.textContent).toBe("战斗");
    expect(rows[3].querySelector(".ep-state")?.textContent).toBe("等外援·出图14分");
    expect(rows[3].querySelector(".ep-pill")?.textContent).toBe("后台 4");
    expect(rows[3].querySelector(".ep-prompt")?.textContent).toBe("第三段地面贴图重画，照 N2 的水彩");
    expect(container.querySelector(".ep-footer")?.textContent).toBe("全机后台：Unity 1 · Codex 2");
    expect(container.querySelector(".edge-panel")?.className).toContain("is-open");
  });

  it("marks Codex windows with a small tag before the name", () => {
    const base = { pid: 1, since: null, background: 0, external: null, lastPrompt: null, state: "idle" as const };
    const report = { windows: [{ ...base, tty: "ttys001", name: "总装", agent: "claude" as const }, { ...base, tty: "ttys002", name: "不渡", agent: "codex" as const }], machine: { unity: 0, codex: 0 } };
    const { container } = render(<EdgePanel preview={{ report, nowSeconds: now }} />);
    const rows = [...container.querySelectorAll(".ep-row")];
    const tags = rows.map((row) => row.querySelector(".ep-agent")?.textContent ?? null);
    const names = rows.map((row) => row.querySelector("strong")?.textContent);
    expect(names).toEqual(["不渡", "总装"]);
    expect(tags).toEqual(["Codex", null]);
  });

  it("says so when no Claude window runs", () => {
    const { container } = render(<EdgePanel preview={{ report: { windows: [], machine: { unity: 0, codex: 0 } }, nowSeconds: now }} />);
    expect(container.querySelector(".ep-empty")?.textContent).toBe("没有在跑的 Claude 窗口");
    expect(container.querySelector(".ep-footer")).toBeNull();
  });
});

describe("EdgePanel sidebar controls", () => {
  afterEach(cleanup);

  it("shows the away switch at the very top with the matching note, and toggles it", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, away: false }} />);
    const panel = container.querySelector(".edge-panel")!;
    const first = [...panel.children].find((child) => !child.classList.contains("ep-resize"));
    expect(first?.className).toContain("ep-away");
    const options = [...container.querySelectorAll(".ep-away-option")];
    expect(options.map((item) => item.textContent)).toEqual(["在家", "外出"]);
    expect(options[0].getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector(".ep-away-note")?.textContent).toBe("手机不推送");
    fireEvent.click(options[1]);
    expect(options[1].getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector(".ep-away-note")?.textContent).toBe("电脑不出声 · 手机推送 · 权限送手机");
  });

  it("pin button has two states and changes the hint", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    const pin = container.querySelector(".ep-pin")!;
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".ep-header span")?.textContent).toBe("⌃⌥⌘T 开关 · Esc 收起");
    fireEvent.click(pin);
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".edge-panel")?.className).toContain("is-pinned");
    expect(container.querySelector(".ep-header span")?.textContent).toBe("已固定在最上层");
  });

  it("has a width handle on the left edge", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    expect(container.querySelector(".ep-resize")?.getAttribute("role")).toBe("separator");
  });

  it("lists every quota source with 5h / weekly countdowns, relay balances and subscription days", () => {
    const fixed = new Date();
    const quota = { snapshots: mockProviderSnapshots(), extras: mockQuotaExtras(fixed.getTime()), descriptors: mockProviderDescriptors(), now: fixed };
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, quota }} />);
    const rows = [...container.querySelectorAll(".eq-row")];
    expect(rows.map((row) => row.querySelector("strong")?.textContent)).toEqual(["Codex", "Claude", "Kimi Code", "Claude 中转站", "Codex 中转站"]);
    const claudeLines = [...rows[1].querySelectorAll(".eq-line > span")].map((item) => item.textContent);
    expect(claudeLines[0]).toMatch(/^5h：1时5[23]分后（\d\d:\d\d）$/);
    expect(claudeLines[1]).toMatch(/^周：4天12时后（周.）$/);
    expect(rows[1].querySelector(".sub-chip")?.textContent).toBe("订阅：剩23天");
    expect(rows[3].querySelector(".eq-balance")?.textContent).toBe("$35.42");
    expect(rows[4].querySelector(".sub-chip")?.className).toContain("sub-chip--critical");
  });

  it("keeps an official source without a reading, so its subscription date stays reachable", () => {
    const fixed = new Date();
    const [codex, claude] = mockProviderSnapshots();
    const failed = { ...claude, shortWindow: null, weeklyWindow: null, status: "unavailable" as const, message: "HTTP 401" };
    const quota = { snapshots: [codex, failed], extras: mockQuotaExtras(fixed.getTime()), descriptors: mockProviderDescriptors(), now: fixed };
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, quota }} />);
    const row = [...container.querySelectorAll(".eq-row")][1];
    expect(row.querySelector("strong")?.textContent).toBe("Claude");
    expect(row.querySelector(".eq-line")?.textContent).toBe("暂时读不到额度");
    expect(row.querySelector(".sub-chip")?.textContent).toBe("订阅：剩23天");
  });
});
