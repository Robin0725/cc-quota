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
  afterEach(cleanup);

  it("lists rows by days left with name, note and a chip; red at ≤ 3 days", () => {
    const { container } = render(<ManualSubsGroup subs={subs} now={now} language="zh-CN" />);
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
    const { container, getByText } = render(<ManualSubsGroup subs={subs} now={now} language="zh-CN" onSave={onSave} onDelete={onDelete} />);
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
    const { container, getByText } = render(<ManualSubsGroup subs={[]} now={now} language="zh-CN" onSave={onSave} />);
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

  it("shows up under the quota rows in the sidebar", () => {
    const { container } = render(<EdgeQuotaSection quota={{ snapshots: mockProviderSnapshots(), extras: mockQuotaExtras(now.getTime()), descriptors: mockProviderDescriptors(), manual: subs, now }} language="zh-CN" />);
    const section = container.querySelector(".ep-quota")!;
    expect(section.lastElementChild?.className).toBe("eq-subs");
    expect(section.querySelectorAll(".eq-row--sub")).toHaveLength(3);
  });
});
