import { useState } from "react";
import { CalendarBlank } from "@phosphor-icons/react";
import { endOfLocalDay, subscriptionLine, subscriptionState } from "../lib/countdown";
import type { ExpiryInfo, Language } from "../types";

/**
 * 「订阅：剩23天」. Manual (or unset) dates open the picker; a date the relay reported itself is
 * shown with an 「自动」 tag and is not editable — the relay is the source of truth for it.
 */
export function SubscriptionChip({ info, now, language = "zh-CN", onEdit, className = "", compact = false }: {
  info: ExpiryInfo | null | undefined;
  now: Date;
  language?: Language;
  onEdit?: () => void;
  className?: string;
  /** Sidebar form (user 10-14): just 「23天」, a calendar icon when unset, 「自动」 only in the tooltip. */
  compact?: boolean;
}) {
  if (compact) return <CompactChip info={info} now={now} language={language} onEdit={onEdit} className={className} />;
  const line = subscriptionLine(info, now, language);
  const auto = info?.source === "auto";
  const classes = `sub-chip${line.critical ? " sub-chip--critical" : ""}${info?.expiresAt ? "" : " sub-chip--unset"}${auto ? " sub-chip--auto" : ""} ${className}`.trim();
  const autoTag = auto ? <i className="sub-chip-auto">{language === "en" ? "auto" : "自动"}</i> : null;
  if (auto || !onEdit) {
    return <span className={classes} title={auto ? (language === "en" ? "Reported by the relay" : "中转站接口自动给出") : undefined}>{line.text}{autoTag}</span>;
  }
  return (
    <button
      type="button"
      className={classes}
      title={language === "en" ? "Set subscription end date" : "点击设置订阅到期日"}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => { event.stopPropagation(); onEdit(); }}
    >
      {line.text}
    </button>
  );
}

function CompactChip({ info, now, language, onEdit, className }: { info: ExpiryInfo | null | undefined; now: Date; language: Language; onEdit?: () => void; className: string }) {
  const en = language === "en";
  const state = subscriptionState(info?.expiresAt, now, language);
  const auto = info?.source === "auto";
  const text = state ? (state.expired ? state.text : state.text.replace(/^剩/, "").replace(/ left$/, "")) : null;
  const title = `${en ? "Subscription" : "订阅"}${state ? `${en ? ": " : "："}${state.text}` : en ? " not set" : "未设置"}${auto ? (en ? " (from the relay)" : "（中转站自动给出）") : onEdit ? (en ? " · click to set" : " · 点击设置") : ""}`;
  const classes = `sub-chip sub-chip--compact${state?.critical ? " sub-chip--critical" : ""}${state ? "" : " sub-chip--unset"} ${className}`.trim();
  const body = text ?? <CalendarBlank size={12} weight="bold" aria-hidden="true" />;
  if (auto || !onEdit) return <span className={classes} title={title} aria-label={title}>{body}</span>;
  return (
    <button type="button" className={classes} title={title} aria-label={title}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => { event.stopPropagation(); onEdit(); }}>
      {body}
    </button>
  );
}

const WEEK_HEAD_ZH = ["一", "二", "三", "四", "五", "六", "日"];
const WEEK_HEAD_EN = ["M", "T", "W", "T", "F", "S", "S"];

/**
 * Mouse-only month picker. The sidebar window can never take keyboard focus (it must not steal
 * typing from the app underneath), so a native date field would be unusable there. One click on a
 * day saves it immediately.
 */
export function ExpiryPicker({ title, info, now, language = "zh-CN", onPick, onClose }: {
  title: string;
  info: ExpiryInfo | null | undefined;
  now: Date;
  language?: Language;
  onPick: (expiresAt: string | null) => void;
  onClose: () => void;
}) {
  const en = language === "en";
  const current = info?.expiresAt ? new Date(info.expiresAt) : null;
  const start = current && !Number.isNaN(current.getTime()) ? current : now;
  const [month, setMonth] = useState({ year: start.getFullYear(), month: start.getMonth() });
  const first = new Date(month.year, month.month, 1);
  const lead = (first.getDay() + 6) % 7;
  const days = new Date(month.year, month.month + 1, 0).getDate();
  const cells: (number | null)[] = [...Array.from({ length: lead }, () => null), ...Array.from({ length: days }, (_, index) => index + 1)];
  const isToday = (day: number) => now.getFullYear() === month.year && now.getMonth() === month.month && now.getDate() === day;
  const isPicked = (day: number) => current !== null && current.getFullYear() === month.year && current.getMonth() === month.month && current.getDate() === day;
  const shift = (delta: number) => setMonth(({ year, month: value }) => {
    const next = new Date(year, value + delta, 1);
    return { year: next.getFullYear(), month: next.getMonth() };
  });
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();
  return (
    <div className="sub-picker-backdrop" onPointerDown={stop} onPointerUp={stop} onClick={(event) => { stop(event); onClose(); }}>
      <div className="sub-picker" role="dialog" aria-label={title} onClick={stop}>
        <header className="sub-picker-head">
          <strong>{title}</strong>
          <span>{en ? "Subscription ends" : "订阅到期日"}</span>
        </header>
        <div className="sub-picker-nav">
          <button type="button" aria-label={en ? "Previous month" : "上个月"} onClick={() => shift(-1)}>‹</button>
          <span>{en ? `${month.year}-${String(month.month + 1).padStart(2, "0")}` : `${month.year}年${month.month + 1}月`}</span>
          <button type="button" aria-label={en ? "Next month" : "下个月"} onClick={() => shift(1)}>›</button>
        </div>
        <div className="sub-picker-grid">
          {(en ? WEEK_HEAD_EN : WEEK_HEAD_ZH).map((label, index) => <i key={`h${index}`}>{label}</i>)}
          {cells.map((day, index) => day === null ? <span key={`e${index}`} /> : (
            <button
              type="button"
              key={day}
              className={`${isToday(day) ? "is-today" : ""}${isPicked(day) ? " is-picked" : ""}`.trim() || undefined}
              onClick={() => onPick(endOfLocalDay(month.year, month.month, day))}
            >
              {day}
            </button>
          ))}
        </div>
        <footer className="sub-picker-foot">
          {info?.source === "manual" ? <button type="button" className="sub-picker-clear" onClick={() => onPick(null)}>{en ? "Clear" : "清除"}</button> : <span />}
          <button type="button" onClick={onClose}>{en ? "Cancel" : "取消"}</button>
        </footer>
      </div>
    </div>
  );
}
