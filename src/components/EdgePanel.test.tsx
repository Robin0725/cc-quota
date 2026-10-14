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
    const counts = container.querySelector(".ep-counts")!;
    expect(counts.getAttribute("title")).toBe("终端 9 · 等你 2");
    expect([...counts.querySelectorAll(".ep-count")].map((item) => [item.className.replace("ep-count", "").trim(), item.textContent])).toEqual([["", "9"], ["ep-count--needsYou", "2"], ["ep-count--approval", "1"], ["ep-count--external", "2"], ["ep-count--working", "2"]]);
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
    expect(container.querySelector(".ep-away-note")).toBeNull();
    fireEvent.click(options[1]);
    expect(options[1].getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector(".ep-away-note")?.textContent).toBe("电脑不出声 · 手机推送 · 权限送手机");
  });

  it("switches between slide, pinned on top and ordinary window, and changes the hint", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    const pin = container.querySelector(".ep-mode-pin")!;
    const win = container.querySelector(".ep-mode-window")!;
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(win.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".ep-hint")?.textContent).toBe("⌃⌥⌘T 开关 · Esc 收起");
    fireEvent.click(pin);
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".edge-panel")?.className).toContain("is-pinned");
    expect(container.querySelector(".ep-hint")?.textContent).toBe("已固定在最上层");
    fireEvent.click(win);
    expect(win.getAttribute("aria-pressed")).toBe("true");
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".ep-hint")?.textContent).toBe("普通窗口");
    fireEvent.click(win);
    expect(win.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".edge-panel")?.className).not.toContain("is-pinned");
  });

  it("＋ lists project lines, paused ones last, and closes after opening one", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    fireEvent.click(container.querySelector(".ep-launch-toggle")!);
    const names = Array.from(container.querySelectorAll(".ep-launch-name")).map((item) => item.firstChild?.textContent);
    expect(names).toEqual(["只聊天", "灵龟庄园", "总装", "皮影"]);
    expect(container.querySelectorAll(".ep-launch-row.is-paused")).toHaveLength(1);
    const codex = container.querySelectorAll(".ep-launch-row")[1].querySelectorAll("button")[1];
    fireEvent.click(codex);
    expect(container.querySelector(".ep-launch")).toBeNull();
    expect(container.querySelector(".ep-message")?.textContent).toBe("不渡·灵龟庄园（Codex） 开起来了");
  });

  it("text size steps by 10% between 80% and 160%", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    expect(container.querySelector(".ep-font")).toBeNull();
    fireEvent.click(container.querySelector(".ep-font-toggle")!);
    const [smaller, larger] = Array.from(container.querySelectorAll<HTMLButtonElement>(".ep-font .ep-pin"));
    for (let i = 0; i < 10; i += 1) fireEvent.click(larger);
    expect(container.querySelector(".ep-font-value")?.textContent).toBe("160%");
    expect(larger.disabled).toBe(true);
    for (let i = 0; i < 10; i += 1) fireEvent.click(smaller);
    expect(container.querySelector(".ep-font-value")?.textContent).toBe("80%");
  });

  it("mirrors itself on the left screen edge", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, left: true }} />);
    expect(container.querySelector(".edge-panel")?.className).toContain("is-left");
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
    expect(rows.map((row) => row.querySelector("strong")?.textContent)).toEqual(["Codex", "Claude", "Kimi Code", "Claude 中转", "Codex 中转"]);
    const claudeLines = [...rows[1].querySelectorAll(".eq-barline")];
    expect(claudeLines.map((line) => line.querySelector("b")?.textContent)).toEqual(["94%", "86%"]);
    expect(claudeLines[0].querySelector("small")?.textContent).toMatch(/^1时5[23]分$/);
    expect(claudeLines[0].getAttribute("title")).toMatch(/^5h：1时5[23]分后（\d\d:\d\d）$/);
    expect(claudeLines[1].querySelector("small")?.textContent).toBe("4天12时");
    expect(claudeLines[0].querySelector(".eq-bar i")).not.toBeNull();
    expect(rows[1].querySelector(".sub-chip")?.textContent).toBe("23天");
    expect(rows[0].querySelector(".sub-chip svg")).not.toBeNull();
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
    expect(row.querySelector(".sub-chip")?.textContent).toBe("23天");
    expect(row.querySelector(".eq-age")?.textContent).toMatch(/前$/);
  });
});
