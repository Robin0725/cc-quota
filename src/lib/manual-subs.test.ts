import { describe, expect, it } from "vitest";
import { addMonths, chipText, daysUntil, manualRows, nextDue, parseDay } from "./manual-subs";
import type { ManualSub } from "../types";

const sub = (over: Partial<ManualSub>): ManualSub => ({ id: "a", name: "A", startDate: "2026-11-09", endDate: "2026-12-09", monthly: false, note: null, ...over });
const now = new Date(2026, 10, 9, 15, 0, 0); // 2026-11-09 local

describe("manual subscriptions", () => {
  it("counts whole calendar days, regardless of the hour", () => {
    expect(daysUntil("2026-12-09", now)).toBe(30);
    expect(daysUntil("2026-11-09", now)).toBe(0);
    expect(daysUntil("2026-11-05", now)).toBe(-4);
    expect(daysUntil("2026-11-10", new Date(2026, 10, 9, 23, 59))).toBe(1);
  });

  it("words the chip: 还剩 N 天 / 今天到期 / 已过期 N 天, red at ≤ 3 days", () => {
    expect(chipText(30)).toEqual({ text: "还剩 30 天", critical: false });
    expect(chipText(4).critical).toBe(false);
    expect(chipText(3)).toEqual({ text: "还剩 3 天", critical: true });
    expect(chipText(0)).toEqual({ text: "今天到期", critical: true });
    expect(chipText(-4)).toEqual({ text: "已过期 4 天", critical: true });
    expect(chipText(2, "en").text).toBe("2d left");
  });

  it("sorts by days left, overdue first, undated last", () => {
    const rows = manualRows([
      sub({ id: "far", endDate: "2026-12-20" }),
      sub({ id: "bad", endDate: "nope" }),
      sub({ id: "old", endDate: "2026-11-01" }),
      sub({ id: "soon", endDate: "2026-11-11" }),
    ], now);
    expect(rows.map((row) => row.sub.id)).toEqual(["old", "soon", "far", "bad"]);
    expect(rows[1].text).toBe("还剩 2 天");
    expect(rows[0].text).toBe("已过期 8 天");
  });

  it("monthly: first due is one month after the start, then every month", () => {
    const monthly = sub({ monthly: true, endDate: null, startDate: "2026-11-09" });
    expect(nextDue(monthly, now)).toBe("2026-12-09");
    expect(nextDue(monthly, new Date(2026, 11, 9, 8))).toBe("2026-12-09");
    expect(nextDue(monthly, new Date(2026, 11, 10, 8))).toBe("2027-01-09");
    expect(nextDue({ ...monthly, startDate: "2026-06-22" }, now)).toBe("2026-11-22");
    expect(nextDue({ ...monthly, startDate: "2027-03-01" }, now)).toBe("2027-04-01");
  });

  it("monthly on the 31st clamps to the month's last day and comes back to 31", () => {
    const start = parseDay("2026-01-31")!;
    expect(addMonths(start, 1)).toBe("2026-02-28");
    expect(addMonths(start, 2)).toBe("2026-03-31");
    expect(addMonths(start, 13)).toBe("2027-02-28");
    expect(addMonths(parseDay("2027-12-31")!, 2)).toBe("2028-02-29");
    const monthly = sub({ monthly: true, endDate: null, startDate: "2026-01-31" });
    expect(nextDue(monthly, new Date(2026, 1, 1))).toBe("2026-02-28");
    expect(nextDue(monthly, new Date(2026, 1, 28))).toBe("2026-02-28");
    expect(nextDue(monthly, new Date(2026, 2, 1))).toBe("2026-03-31");
    expect(nextDue(monthly, new Date(2026, 3, 1))).toBe("2026-04-30");
  });

  it("rejects impossible dates", () => {
    expect(parseDay("2026-02-30")).toBeNull();
    expect(nextDue(sub({ endDate: "2026-13-01" }), now)).toBeNull();
  });
});
