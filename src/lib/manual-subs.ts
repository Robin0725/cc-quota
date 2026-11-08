import type { Language, ManualSub } from "../types";
import { SUBSCRIPTION_WARN_DAYS } from "./countdown";

/** Parses `YYYY-MM-DD` as a local calendar day (no time-zone drift). */
export function parseDay(value: string | null | undefined): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(y, m - 1, d);
  return check.getFullYear() === y && check.getMonth() === m - 1 && check.getDate() === d ? { y, m, d } : null;
}

const pad = (value: number) => String(value).padStart(2, "0");
const format = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** The start day `k` months on, clamped to that month's last day (1-31 → 2-28/29 → 3-31 again). */
export function addMonths(start: { y: number; m: number; d: number }, k: number): string {
  const index = start.y * 12 + (start.m - 1) + k;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  const last = new Date(y, m, 0).getDate();
  return format(y, m, Math.min(start.d, last));
}

const dayNumber = (day: { y: number; m: number; d: number }) => Math.round(Date.UTC(day.y, day.m - 1, day.d) / 86_400_000);

/** Whole calendar days from `now`'s day to `due`; negative once past. */
export function daysUntil(due: string, now: Date): number | null {
  const target = parseDay(due);
  if (!target) return null;
  return dayNumber(target) - dayNumber({ y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() });
}

/**
 * The date the person has to act on: the fixed end day, or for 「按月续」 the first monthly
 * anniversary of the start day (at least one month after it) that is not yet past.
 */
export function nextDue(sub: ManualSub, now: Date): string | null {
  if (!sub.monthly) return parseDay(sub.endDate) ? sub.endDate : null;
  const start = parseDay(sub.startDate);
  if (!start) return null;
  const today = dayNumber({ y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() });
  let k = Math.max(1, (now.getFullYear() * 12 + now.getMonth()) - (start.y * 12 + start.m - 1) - 1);
  for (let guard = 0; guard < 1200; guard += 1, k += 1) {
    const due = addMonths(start, k);
    if (dayNumber(parseDay(due)!) >= today) return due;
  }
  return null;
}

export interface ManualRow {
  sub: ManualSub;
  due: string | null;
  days: number | null;
  text: string;
  critical: boolean;
}

/** 「还剩 N 天」/「今天到期」/「已过期 N 天」. Critical at ≤ 3 days, like the other chips. */
export function chipText(days: number | null, language: Language = "zh-CN"): { text: string; critical: boolean } {
  const en = language === "en";
  if (days === null) return { text: en ? "no date" : "没日期", critical: false };
  if (days < 0) return { text: en ? `${-days}d overdue` : `已过期 ${-days} 天`, critical: true };
  if (days === 0) return { text: en ? "ends today" : "今天到期", critical: true };
  return { text: en ? `${days}d left` : `还剩 ${days} 天`, critical: days <= SUBSCRIPTION_WARN_DAYS };
}

/** Fewest days left first; already-past ones lead (most overdue first); undated last. */
export function manualRows(subs: ManualSub[] | null | undefined, now: Date, language: Language = "zh-CN"): ManualRow[] {
  return (subs ?? [])
    .map((sub) => {
      const due = nextDue(sub, now);
      const days = due ? daysUntil(due, now) : null;
      return { sub, due, days, ...chipText(days, language) };
    })
    .sort((a, b) => (a.days ?? Infinity) - (b.days ?? Infinity));
}
