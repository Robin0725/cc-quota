import { useEffect, useState } from "react";
import type { ExpiryInfo, GeminiBalance, Language, RelayBalance, RelayDaily, RelaySnapshot, UsageWindow } from "../types";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Subscription turns red at or below this many days left. */
export const SUBSCRIPTION_WARN_DAYS = 3;

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * Time left until `value`, plus the moment itself:
 * under a day → 「2时13分后（16:40）」, a day or more → 「3天4时后（周六）」.
 */
export function formatCountdown(value: string | null | undefined, now: Date, language: Language = "zh-CN"): string {
  const en = language === "en";
  if (!value) return en ? "time unknown" : "时间未知";
  const target = new Date(value);
  if (Number.isNaN(target.getTime())) return en ? "time unknown" : "时间未知";
  const delta = target.getTime() - now.getTime();
  if (delta <= 0) return en ? "updating" : "正在更新";
  const minutes = Math.ceil(delta / MINUTE);
  if (minutes < 24 * 60) {
    const clock = `${pad(target.getHours())}:${pad(target.getMinutes())}`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (en) return `in ${hours ? `${hours}h ` : ""}${rest}m (${clock})`;
    return `${hours ? `${hours}时` : ""}${rest}分后（${clock}）`;
  }
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  if (en) return `in ${days}d ${hours}h (${WEEKDAYS_EN[target.getDay()]})`;
  return `${days}天${hours}时后（${WEEKDAYS_ZH[target.getDay()]}）`;
}

/** 「5h：2时13分后（16:40）」 / 「周：3天4时后（周六）」 */
export function windowCountdown(kind: "short" | "weekly", window: UsageWindow | null | undefined, now: Date, language: Language = "zh-CN"): string {
  const label = kind === "short" ? "5h" : language === "en" ? "Week" : "周";
  return `${label}${language === "en" ? ": " : "："}${formatCountdown(window?.resetsAt, now, language)}`;
}

export type SubscriptionState = { text: string; critical: boolean; expired: boolean };

/** 「剩23天」; under a day 「剩5时」; past 「已到期」. Red at ≤ {@link SUBSCRIPTION_WARN_DAYS} days. */
export function subscriptionState(expiresAt: string | null | undefined, now: Date, language: Language = "zh-CN"): SubscriptionState | null {
  if (!expiresAt) return null;
  const target = new Date(expiresAt).getTime();
  if (Number.isNaN(target)) return null;
  const delta = target - now.getTime();
  const en = language === "en";
  if (delta <= 0) return { text: en ? "expired" : "已到期", critical: true, expired: true };
  const critical = delta <= SUBSCRIPTION_WARN_DAYS * DAY;
  if (delta < DAY) {
    const hours = Math.max(1, Math.ceil(delta / (60 * MINUTE)));
    return { text: en ? `${hours}h left` : `剩${hours}时`, critical, expired: false };
  }
  const days = Math.floor(delta / DAY);
  return { text: en ? `${days}d left` : `剩${days}天`, critical, expired: false };
}

/** 「订阅：剩23天」, or 「订阅：未设置」 when no date is known. */
export function subscriptionLine(info: ExpiryInfo | null | undefined, now: Date, language: Language = "zh-CN"): { text: string; critical: boolean } {
  const label = language === "en" ? "Sub: " : "订阅：";
  const state = subscriptionState(info?.expiresAt, now, language);
  if (!state) return { text: `${label}${language === "en" ? "not set" : "未设置"}`, critical: false };
  return { text: `${label}${state.text}`, critical: state.critical };
}

export function formatBalance(balance: RelayBalance | null | undefined): string {
  if (!balance || !Number.isFinite(balance.remaining)) return "—";
  const amount = balance.remaining.toFixed(2);
  const unit = balance.unit.trim().toUpperCase();
  if (unit === "USD" || unit === "") return `$${amount}`;
  if (unit === "CNY" || unit === "RMB") return `¥${amount}`;
  return `${amount} ${balance.unit}`;
}

export interface GeminiView {
  balance: string;
  month: string;
  low: boolean;
  stale: boolean;
  title: string | undefined;
}

const usd = (value: number | null | undefined) => (value === null || value === undefined || !Number.isFinite(value) ? "—" : `$${value.toFixed(2)}`);

/** Text for the Gemini row: unknown numbers become a dash, and the helper's reason becomes the tooltip. */
export function geminiView(gemini: GeminiBalance | null | undefined, language: Language = "zh-CN"): GeminiView | null {
  if (!gemini) return null;
  const en = language === "en";
  const low = gemini.low && gemini.balance !== null;
  const lowNote = low && gemini.lowThreshold !== null ? (en ? `Below the ${usd(gemini.lowThreshold)} threshold` : `低于 ${usd(gemini.lowThreshold)} 阈值`) : null;
  return {
    balance: gemini.balance === null ? "—" : `${usd(gemini.balance)}${en ? " est." : "（估）"}`,
    month: usd(gemini.monthSpent),
    low,
    stale: gemini.status !== "ok",
    title: [gemini.reason, lowNote].filter(Boolean).join(" · ") || undefined,
  };
}

/**
 * A relay with nothing left to spend: no number at all, the relay says it is inactive, its
 * subscription date has passed, or it is pay-as-you-go (no daily cap) at zero balance. Hidden on the desktop and left out of the phone file
 * (`inbox_quota::relay_alive` mirrors this rule); it comes back by itself once it is topped up.
 */
export function relayIsDead(relay: RelaySnapshot, expiry: ExpiryInfo | null | undefined, now: Date): boolean {
  // No number at all (a lapsed subscription answers without one, or cannot be read after a
  // restart): nothing to show but a dash. A relay read earlier keeps its stale numbers instead.
  if (!relay.balance && !relay.daily) return true;
  if (relay.isActive === false) return true;
  const expiresAt = expiry?.expiresAt ?? relay.expiresAt;
  const end = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (Number.isFinite(end) && end <= now.getTime()) return true;
  return !relay.daily && relay.balance !== null && relay.balance.remaining <= 0;
}

/** Relays worth a row: configured in CC Switch and still with something to spend. */
export function shownRelays(relays: RelaySnapshot[] | null | undefined, expiry?: Record<string, ExpiryInfo> | null, now: Date = new Date()): RelaySnapshot[] {
  return (relays ?? []).filter((item) => item.status !== "not_configured" && !relayIsDead(item, expiry?.[item.id], now));
}

/** Local end of the picked day, as an ISO string — what a "到期日" means to a person. */
export function endOfLocalDay(year: number, month: number, day: number): string {
  return new Date(year, month, day, 23, 59, 59).toISOString();
}

/**
 * Current time that re-renders at every wall-clock minute boundary, so countdowns tick in step
 * with the clock instead of drifting up to a minute behind it.
 */
export function useMinuteNow(fixed?: Date): Date {
  const [now, setNow] = useState(() => fixed ?? new Date());
  useEffect(() => {
    if (fixed) return;
    let timer: number | undefined;
    const schedule = () => {
      const wait = MINUTE - (Date.now() % MINUTE) + 50;
      timer = window.setTimeout(() => { setNow(new Date()); schedule(); }, wait);
    };
    schedule();
    return () => { if (timer !== undefined) window.clearTimeout(timer); };
  }, [fixed]);
  return fixed ?? now;
}

/**
 * Daily-capped relay: 「今日 $283.88」 and 「明天01:00重置」 (local clock). `reset` is null when
 * the relay gave nothing to infer it from.
 */
export function dailyQuota(daily: RelayDaily | null | undefined, now: Date, language: Language = "zh-CN"): { amount: string; limit: string; reset: string | null; empty: boolean } | null {
  if (!daily) return null;
  const en = language === "en";
  const amount = formatBalance({ remaining: daily.remaining, unit: daily.unit });
  const limit = formatBalance({ remaining: daily.limit, unit: daily.unit }).replace(/\.00$/, "");
  let reset: string | null = null;
  const target = daily.resetsAt ? new Date(daily.resetsAt) : null;
  if (target && !Number.isNaN(target.getTime()) && target.getTime() > now.getTime()) {
    const clock = `${pad(target.getHours())}:${pad(target.getMinutes())}`;
    const dayDiff = Math.round((new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / DAY);
    const day = dayDiff === 0 ? (en ? "today " : "今天") : dayDiff === 1 ? (en ? "tomorrow " : "明天") : `${target.getMonth() + 1}/${target.getDate()} `;
    reset = en ? `resets ${day}${clock}` : `${day}${clock}重置`;
  }
  return { amount, limit, reset, empty: daily.remaining <= 0.005 };
}
