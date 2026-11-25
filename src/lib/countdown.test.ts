import { describe, expect, it } from "vitest";
import { dailyQuota, endOfLocalDay, formatBalance, formatCountdown, geminiView, shownRelays, subscriptionLine, subscriptionState, windowCountdown } from "./countdown";
import type { RelaySnapshot } from "../types";

// Local-time construction keeps these independent of the machine's time zone.
const now = new Date(2026, 9, 1, 14, 27, 0); // 2026-10-01 (Thu) 14:27 local

describe("countdowns", () => {
  it("reads 「2时13分后（16:40）」 for the 5-hour window", () => {
    const reset = new Date(2026, 9, 1, 16, 40, 0).toISOString();
    expect(formatCountdown(reset, now)).toBe("2时13分后（16:40）");
    expect(windowCountdown("short", { remainingPercent: 40, resetsAt: reset, windowSeconds: 18_000 }, now)).toBe("5h：2时13分后（16:40）");
  });

  it("drops the hour part under an hour", () => {
    expect(formatCountdown(new Date(2026, 9, 1, 14, 40, 0).toISOString(), now)).toBe("13分后（14:40）");
  });

  it("reads 「3天4时后（周六）」 for the weekly window", () => {
    const reset = new Date(2026, 9, 4, 18, 27, 0).toISOString(); // 2026-10-04 is a Sunday
    const saturday = new Date(2026, 9, 3, 18, 27, 0).toISOString();
    expect(formatCountdown(saturday, now)).toBe("2天4时后（周六）");
    expect(windowCountdown("weekly", { remainingPercent: 80, resetsAt: reset, windowSeconds: 604_800 }, now)).toBe("周：3天4时后（周日）");
  });

  it("handles unknown and elapsed instants without inventing numbers", () => {
    expect(formatCountdown(null, now)).toBe("时间未知");
    expect(formatCountdown("garbage", now)).toBe("时间未知");
    expect(formatCountdown(new Date(2026, 9, 1, 14, 0).toISOString(), now)).toBe("正在更新");
  });

  it("moves with the clock", () => {
    const reset = new Date(2026, 9, 1, 16, 40, 0).toISOString();
    expect(formatCountdown(reset, new Date(2026, 9, 1, 14, 28, 0))).toBe("2时12分后（16:40）");
  });
});

describe("subscription", () => {
  it("reads 「订阅：剩23天」 and only turns critical at three days or less", () => {
    expect(subscriptionLine({ expiresAt: new Date(2026, 9, 24, 15, 0).toISOString(), source: "manual" }, now)).toEqual({ text: "订阅：剩23天", critical: false });
    expect(subscriptionState(new Date(2026, 9, 4, 14, 28).toISOString(), now)?.critical).toBe(false);
    expect(subscriptionState(new Date(2026, 9, 4, 14, 27).toISOString(), now)).toEqual({ text: "剩3天", critical: true, expired: false });
    expect(subscriptionState(new Date(2026, 9, 1, 19, 0).toISOString(), now)).toEqual({ text: "剩5时", critical: true, expired: false });
    expect(subscriptionState(new Date(2026, 8, 30).toISOString(), now)).toEqual({ text: "已到期", critical: true, expired: true });
  });

  it("says 未设置 when no date is known", () => {
    expect(subscriptionLine({ expiresAt: null, source: null }, now)).toEqual({ text: "订阅：未设置", critical: false });
    expect(subscriptionLine(undefined, now).text).toBe("订阅：未设置");
  });

  it("stores a picked day as the end of that local day", () => {
    const value = new Date(endOfLocalDay(2026, 9, 24));
    expect([value.getFullYear(), value.getMonth(), value.getDate(), value.getHours(), value.getMinutes()]).toEqual([2026, 9, 24, 23, 59]);
  });
});

describe("relays", () => {
  it("formats balances by unit", () => {
    expect(formatBalance({ remaining: 35.41714, unit: "USD" })).toBe("$35.42");
    expect(formatBalance({ remaining: 3, unit: "CNY" })).toBe("¥3.00");
    expect(formatBalance({ remaining: 3, unit: "pts" })).toBe("3.00 pts");
    expect(formatBalance(null)).toBe("—");
  });

  it("hides relays CC Switch does not have", () => {
    const base: RelaySnapshot = { id: "claude-relay", displayName: "Claude 中转", plan: null, balance: { remaining: 5, unit: "USD" }, isActive: null, expiresAt: null, status: "ok", updatedAt: "", message: null };
    expect(shownRelays([base, { ...base, id: "codex-relay", status: "not_configured" }]).map((item) => item.id)).toEqual(["claude-relay"]);
    expect(shownRelays(undefined)).toEqual([]);
  });

  it("hides relays with nothing left to spend", () => {
    const now = new Date("2026-10-14T12:00:00Z");
    const base: RelaySnapshot = { id: "claude-relay", displayName: "Claude 中转", plan: null, balance: { remaining: 5, unit: "USD" }, isActive: null, expiresAt: "2026-12-01T00:00:00Z", status: "ok", updatedAt: "", message: null };
    const ids = (relays: RelaySnapshot[], expiry?: Record<string, { expiresAt: string | null; source: null }>) => shownRelays(relays, expiry, now).map((item) => item.id);
    expect(ids([base])).toEqual(["claude-relay"]);
    expect(ids([{ ...base, expiresAt: "2026-10-08T00:51:55+08:00" }])).toEqual([]);
    expect(ids([{ ...base, balance: { remaining: 0, unit: "USD" } }])).toEqual([]);
    expect(ids([{ ...base, balance: { remaining: 0, unit: "USD" }, daily: { remaining: 0, limit: 300, unit: "USD", resetsAt: null } }])).toEqual(["claude-relay"]);
    expect(ids([{ ...base, expiresAt: null }], { "claude-relay": { expiresAt: "2026-10-01T00:00:00Z", source: null } })).toEqual([]);
    expect(ids([{ ...base, status: "unavailable", balance: null, expiresAt: null }])).toEqual([]);
    expect(ids([{ ...base, status: "stale" }])).toEqual(["claude-relay"]);
    expect(ids([{ ...base, balance: null }])).toEqual([]);
    expect(ids([{ ...base, isActive: false }])).toEqual([]);
  });

  it("reads a daily cap as today's remaining and when it refills", () => {
    const reset = new Date(2026, 9, 2, 1, 0).toISOString();
    expect(dailyQuota({ remaining: 0, limit: 300, unit: "USD", resetsAt: reset }, now)).toEqual({ amount: "$0.00", limit: "$300", reset: "明天01:00重置", empty: true });
    expect(dailyQuota({ remaining: 283.877, limit: 300, unit: "USD", resetsAt: null }, now)?.reset).toBeNull();
    expect(dailyQuota(null, now)).toBeNull();
  });
});

describe("geminiView", () => {
  const base = { balance: 7.8, monthSpent: 2.184, lowThreshold: 3, low: false, reason: null, status: "ok" as const, updatedAt: "2026-11-24T00:00:00Z" };

  it("hides the row without data", () => {
    expect(geminiView(null)).toBeNull();
    expect(geminiView(undefined)).toBeNull();
  });

  it("shows balance (estimated) and month spend", () => {
    const view = geminiView(base);
    expect(view).toMatchObject({ balance: "$7.80（估）", month: "$2.18", low: false, stale: false, title: undefined });
  });

  it("marks a low balance and explains the threshold", () => {
    const view = geminiView({ ...base, balance: 2.5, low: true });
    expect(view?.low).toBe(true);
    expect(view?.title).toContain("$3.00");
  });

  it("shows a dash and the reason when numbers are unknown", () => {
    const view = geminiView({ ...base, balance: null, monthSpent: null, reason: "没填充值总额", status: "stale" });
    expect(view).toMatchObject({ balance: "—", month: "—", low: false, stale: true, title: "没填充值总额" });
  });
});
