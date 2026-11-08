// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { ManualSubsGroup } from "./ManualSubs";
import { EdgeQuotaSection } from "./EdgePanel";
import { mockManualSubs, mockProviderDescriptors, mockProviderSnapshots, mockQuotaExtras } from "../lib/bridge";
import type { ManualSub } from "../types";

const now = new Date(2026, 9, 27, 14, 0, 0);
const subs = mockManualSubs(now);

describe("ManualSubsGroup", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("lists rows by days left with name, note and a chip; red at ≤ 3 days", () => {
    const { container } = render(<ManualSubsGroup subs={subs} now={now} language="zh-CN" initialOpen />);
    const rows = [...container.querySelectorAll(".eq-row--sub")];
    expect(rows.map((row) => row.querySelector("strong")?.textContent)).toEqual(["Midjourney", "Suno Pro", "即梦会员"]);
    expect(rows.map((row) => row.querySelector(".sub-chip")?.textContent)).toEqual(["已过期 4 天", "还剩 2 天", expect.stringMatching(/^还剩 \d+ 天$/)]);
    expect(rows[0].querySelector(".sub-chip--critical")).not.toBeNull();
    expect(rows[1].querySelector(".sub-chip--critical")).not.toBeNull();
    expect(rows[2].querySelector(".sub-chip--critical")).toBeNull();
    expect(rows[1].querySelector(".eq-line")?.textContent).toBe("每月 20 次下载（下载才带商用权）");
    expect(rows[0].querySelector(".eq-line")).toBeNull();
  });

  it("opens the editor from a row, saves changes and can delete", () => {
    const onSave = vi.fn();
    const onDelete = vi.fn();
    const { container, getByText } = render(<ManualSubsGroup subs={subs} now={now} language="zh-CN" onSave={onSave} onDelete={onDelete} initialOpen />);
    fireEvent.click(container.querySelectorAll(".eq-row--sub")[1]);
    const name = container.querySelector<HTMLInputElement>('.sub-editor input[type="text"]')!;
    expect(name.value).toBe("Suno Pro");
    fireEvent.change(name, { target: { value: "Suno Premier" } });
    fireEvent.click(getByText("保存"));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: "mock-suno", name: "Suno Premier", monthly: false }));
    expect(container.querySelector(".sub-editor")).toBeNull();

    fireEvent.click(container.querySelectorAll(".eq-row--sub")[0]);
    fireEvent.click(getByText("删除"));
    expect(onDelete).toHaveBeenCalledWith("mock-old");
  });

  it("adds a monthly subscription: no end day needed, end field hidden", () => {
    const onSave = vi.fn();
    const { container, getByText } = render(<ManualSubsGroup subs={[]} now={now} language="zh-CN" onSave={onSave} initialOpen />);
    fireEvent.click(container.querySelector(".eq-add")!);
    expect(container.querySelectorAll('.sub-editor input[type="date"]')).toHaveLength(2);
    fireEvent.click(getByText("保存"));
    expect(container.querySelector(".sub-editor-error")?.textContent).toBe("名字不能空");
    fireEvent.change(container.querySelector('.sub-editor input[type="text"]')!, { target: { value: "ChatGPT" } });
    fireEvent.click(getByText("保存"));
    expect(container.querySelector(".sub-editor-error")?.textContent).toBe("要填到期日，或勾按月续");
    fireEvent.click(container.querySelector('.sub-editor input[type="checkbox"]')!);
    expect(container.querySelectorAll('.sub-editor input[type="date"]')).toHaveLength(1);
    fireEvent.click(getByText("保存"));
    const saved = onSave.mock.calls[0][0] as ManualSub;
    expect(saved).toMatchObject({ id: "", name: "ChatGPT", startDate: "2026-10-27", endDate: null, monthly: true, note: null });
  });

  it("collapses to the two most urgent chips and expands back to the original list", () => {
    const { container } = render(<ManualSubsGroup subs={subs} now={now} language="zh-CN" />);
    const toggle = container.querySelector(".eq-subs-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect([...toggle.querySelectorAll(".eq-sub-summary-chip")].map((chip) => chip.textContent)).toEqual(["已过期 4天", "Suno Pro 2天"]);
    expect(toggle.querySelectorAll(".sub-chip--critical")).toHaveLength(2);
    expect(toggle.querySelector(".eq-sub-count")?.textContent).toBe("全部 3");
    expect(container.querySelectorAll(".eq-row--sub")).toHaveLength(0);
    expect(container.querySelector(".eq-add")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".eq-row--sub")).toHaveLength(3);
    expect(container.querySelector(".eq-add")?.textContent).toBe("订阅");
    fireEvent.click(toggle);
    expect(container.querySelectorAll(".eq-row--sub")).toHaveLength(0);
  });

  it("shows only the nearest grey chip when no subscription is urgent", () => {
    const { container } = render(<ManualSubsGroup subs={[subs[1]]} now={now} language="zh-CN" />);
    const chips = [...container.querySelectorAll(".eq-sub-summary-chip")];
    expect(chips.map((chip) => chip.textContent)).toEqual(["即梦会员 16天"]);
    expect(chips[0].classList.contains("sub-chip--critical")).toBe(false);
  });

  it("shows up under the quota rows in the sidebar", () => {
    const { container } = render(<EdgeQuotaSection quota={{ snapshots: mockProviderSnapshots(), extras: mockQuotaExtras(now.getTime()), descriptors: mockProviderDescriptors(), manual: subs, now }} language="zh-CN" initialOpen subsOpen />);
    const section = container.querySelector(".ep-quota")!;
    expect(section.lastElementChild?.className).toBe("eq-subs is-open");
    expect(section.querySelectorAll(".eq-row--sub")).toHaveLength(3);
  });

  it("collapses officials to weekly bars and relays to numbers without bars", () => {
    const { container } = render(<EdgeQuotaSection quota={{ snapshots: mockProviderSnapshots(), extras: mockQuotaExtras(now.getTime()), descriptors: mockProviderDescriptors(), manual: subs, now }} language="zh-CN" />);
    const rows = [...container.querySelectorAll(".ep-quota > .eq-row")];
    expect(rows).toHaveLength(5);
    for (const row of rows.slice(0, 3)) {
      expect(row.querySelectorAll(".eq-barline")).toHaveLength(1);
      expect(row.querySelector(".eq-barline em")?.textContent).toBe("周");
      expect(row.querySelector(".eq-barline small")?.textContent).not.toBe("");
      expect(row.querySelector(".sub-chip")).not.toBeNull();
    }
    expect(rows[0].querySelector(".eq-barline b")?.textContent).toBe("42%");
    expect(rows[3].querySelector(".eq-relay-summary")?.textContent).toBe("今日$35.42/$300");
    expect(rows[4].querySelector(".eq-relay-summary")?.textContent).toBe("余额$459.32");
    expect(rows[3].querySelector(".eq-bar")).toBeNull();
    expect(rows[4].querySelector(".eq-bar")).toBeNull();
  });

  it("keeps the low-week alarm red and falls back to the existing short line without weekly data", () => {
    const snapshots = mockProviderSnapshots();
    snapshots[0] = { ...snapshots[0], weeklyWindow: { ...snapshots[0].weeklyWindow!, remainingPercent: 8 } };
    snapshots[2] = { ...snapshots[2], weeklyWindow: null };
    const { container } = render(<EdgeQuotaSection quota={{ snapshots, extras: mockQuotaExtras(now.getTime()), descriptors: mockProviderDescriptors(), now }} language="zh-CN" initialOpen={false} />);
    const rows = [...container.querySelectorAll(".ep-quota > .eq-row")];
    expect(rows[0].querySelector(".eq-pct--critical")?.textContent).toBe("8%");
    expect(rows[0].querySelector(".eq-bar--none")).toBeNull();
    expect(rows[0].querySelector(".eq-tier--critical")).not.toBeNull();
    expect(rows[2].querySelectorAll(".eq-barline")).toHaveLength(1);
    expect(rows[2].querySelector(".eq-barline em")?.textContent).toBe("5h");
  });

  it("remembers quota and subscription collapse states independently", () => {
    const quota = { snapshots: mockProviderSnapshots(), extras: mockQuotaExtras(now.getTime()), descriptors: mockProviderDescriptors(), manual: subs, now };
    const first = render(<EdgeQuotaSection quota={quota} language="zh-CN" />);
    expect(first.container.querySelector(".ep-quota")?.className).toContain("is-collapsed");
    expect(first.container.querySelector(".eq-subs")?.className).not.toContain("is-open");
    fireEvent.click(first.container.querySelector(".eq-quota-toggle")!);
    expect(first.container.querySelectorAll(".eq-row--sub")).toHaveLength(0);
    fireEvent.click(first.container.querySelector(".eq-subs-toggle")!);
    expect(window.localStorage.getItem("cc-quota.edge.quota-open")).toBe("1");
    expect(window.localStorage.getItem("cc-quota.edge.subs-open")).toBe("1");
    first.unmount();
    const second = render(<EdgeQuotaSection quota={quota} language="zh-CN" />);
    expect(second.container.querySelector(".ep-quota")?.className).toContain("is-open");
    expect(second.container.querySelectorAll(".ep-quota > .eq-row")[0].querySelectorAll(".eq-barline")).toHaveLength(2);
    expect(second.container.querySelectorAll(".eq-row--sub")).toHaveLength(3);
    fireEvent.click(second.container.querySelector(".eq-quota-toggle")!);
    expect(window.localStorage.getItem("cc-quota.edge.quota-open")).toBe("0");
    expect(window.localStorage.getItem("cc-quota.edge.subs-open")).toBe("1");
  });
});
