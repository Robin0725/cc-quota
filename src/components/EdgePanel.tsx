import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import { AppWindow, Crown, DotsThree, Minus, Plus, FolderSimple, PushPin, TerminalWindow, TextAa } from "@phosphor-icons/react";
import { LaunchMenu } from "./LaunchMenu";
import { EdgeMachine } from "./EdgeMachine";
import { BoardTab, TaskDock, TaskDrawer, type BoardNotice } from "./BoardTab";
import { BOARD_POLL_MS } from "../lib/board";
import { mergeButlerStatus, mergeMachineStatus } from "../lib/machine";
import { EDGE_MAX_FONT, EDGE_MIN_FONT, clampEdgeWidth, edgeBringFront, edgePanelClose, fetchCachedSnapshots, fetchClaudeWindows, fetchBoard, fetchButlerStatus, fetchMachineStatus, openButlerReport, runButlerNow, fetchProviderDescriptors, fetchQuotaExtras, fetchManualSubs, saveManualSub, deleteManualSub, focusTerminalTab, getAwayMode, getEdgeSettings, getPreferences, listenEdgePanel, listenEdgePin, listenEdgeSide, listenQuotaExtras, listenSnapshots, setAwayMode, setEdgeFont, setEdgeMode, setEdgeWidth, setSubscriptionExpiry } from "../lib/bridge";
import { clampPercent, isSnapshotDisplayable, quotaTier } from "../lib/format";
import { dailyQuota, formatBalance, geminiView, shownRelays, subscriptionState, useMinuteNow, windowCountdown } from "../lib/countdown";
import { ExpiryPicker, SubscriptionChip } from "./Subscription";
import { ManualSubsGroup, subsSummary } from "./ManualSubs";
import { copy, normalizeLanguage } from "../lib/i18n";
import { readEdgeSectionOpen, writeEdgeSectionOpen } from "../lib/edge-sections";
import { bgGroups, bgRecentText, bgSilentSince, DURATION_TIERS, durationTier, edgeModeOf, focusMessage, formatRunTime, groupByProject, isLongRunning, nextEdgeMode, showsDuration, isCodexWindow, machineJobsText, readWindowsSort, sortWindows, stateText, summaryState, windowKind, WINDOWS_POLL_MS, writeWindowsSort, type WindowsSort } from "../lib/windows";
import type { BoardData, ButlerStatus, MachineStatus, ClaudeWindow, ClaudeWindowState, ClaudeWindowsReport, Language, ProviderDescriptorDto, ProviderSnapshot, ManualSub, QuotaExtras, UsageWindow } from "../types";

/** Matches `edge::SHORTCUT_LABEL` in Rust. */
export const EDGE_SHORTCUT = "⌃⌥⌘T";
/** The away marker can also change from the terminal (`外出.sh`); re-read this often while open. */
export const AWAY_POLL_MS = 3_000;
/** Same pace as the orb card while expanded. */
const MACHINE_POLL_MS = 3_000;
/** How long the one-line answer of a task button stays on screen. */
const NOTICE_MS = 6_000;
export type EdgeTab = "quota" | "tasks";
/** The task drawer: only its handle shows, half the panel, or the whole panel. */
export type DrawerState = "closed" | "half" | "full";

/** How the quota block draws: plain text lines, or a bar per window (user 10-14 picked bars). */
export type QuotaLook = "text" | "bars";
/** How a busy terminal row moves: just the breathing dot, or a soft glow drifting behind it (user 10-14). */
export type WorkingLook = "breathe" | "aurora";
/** What the desktop build ships; the playground can show the others side by side. */
export const EDGE_LOOK: { quota: QuotaLook; working: WorkingLook; external: WorkingLook } = { quota: "bars", working: "aurora", external: "aurora" };

interface Props {
  /** Playground: fixed data, always open, no bridge calls. */
  preview?: { left?: boolean; report: ClaudeWindowsReport; language?: Language; nowSeconds: number; message?: string; dark?: boolean; pinned?: boolean; away?: boolean; quota?: EdgeQuota; quotaOpen?: boolean; quotaHidden?: boolean; subsOpen?: boolean; quotaLook?: QuotaLook; workingLook?: WorkingLook; externalLook?: WorkingLook; machine?: MachineStatus; machineOpen?: boolean; butler?: ButlerStatus; board?: BoardData; tab?: EdgeTab; drawer?: DrawerState; sort?: WindowsSort; };
}

/** Quota block data; the playground and tests pass it in, the desktop build reads it from Rust. */
export interface EdgeQuota {
  snapshots: ProviderSnapshot[];
  extras: QuotaExtras | null;
  descriptors: ProviderDescriptorDto[];
  /** Hand-entered subscriptions; absent until read. */
  manual?: ManualSub[] | null;
  /** Preview only: open the editor of this subscription (empty string = the add form). */
  openManualEditor?: string;
  now?: Date;
}

function WindowLine({ kind, window, now, language }: { kind: "short" | "weekly"; window: UsageWindow | null; now: Date; language: Language; labelSlot?: boolean }) {
  if (!window) return null;
  const percent = clampPercent(window.remainingPercent);
  return (
    <span className="eq-line">
      <span>{windowCountdown(kind, window, now, language)}</span>
      <b className={`eq-pct eq-pct--${quotaTier(percent)}`}>{percent}%</b>
    </span>
  );
}

/** 「12分钟前」: how old a reading is, shown beside a source whose last refresh failed. */
function ageText(value: string | null | undefined, now: Date, language: Language): string | null {
  const at = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const minutes = Math.max(1, Math.floor((now.getTime() - at) / 60_000));
  const en = language === "en";
  if (minutes < 60) return en ? `${minutes}m ago` : `${minutes}分钟前`;
  if (minutes < 1440) return en ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 60)}小时前`;
  return en ? `${Math.floor(minutes / 1440)}d ago` : `${Math.floor(minutes / 1440)}天前`;
}

/** 「1时18分」 / 「3天4时」: the reset countdown without the clock, for the chart rows. */
function shortCountdown(value: string | null, now: Date, language: Language): string {
  const end = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(end)) return "";
  const minutes = Math.ceil((end - now.getTime()) / 60_000);
  if (minutes <= 0) return language === "en" ? "now" : "刷新中";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return language === "en" ? `${days}d ${hours}h` : `${days}天${hours}时`;
  return language === "en" ? `${hours ? `${hours}h ` : ""}${minutes % 60}m` : `${hours ? `${hours}时` : ""}${minutes % 60}分`;
}

/** Share of the window's time still to run (0–100): where the bar would sit if usage were even. */
function timeLeftPercent(window: UsageWindow, now: Date): number | null {
  const end = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  if (!Number.isFinite(end) || window.windowSeconds <= 0) return null;
  return Math.max(0, Math.min(100, ((end - now.getTime()) / 1000 / window.windowSeconds) * 100));
}

/** One bar: fill = quota left, tick = time left. Fill short of the tick = spending faster than time. */
function QuotaBar({ percent, pace, label }: { percent: number; pace?: number | null; label: string }) {
  const style = { "--fill": `${percent}%`, ...(pace === null || pace === undefined ? {} : { "--pace": `${pace}%` }) } as CSSProperties;
  return (
    <span className={`eq-bar eq-tier--${quotaTier(percent)}`} style={style} role="img" aria-label={label}>
      <i />
      {pace === null || pace === undefined ? null : <u />}
    </span>
  );
}

/** `labelSlot`: some row shows a 5h window, so the weekly lines keep an empty label lane to stay aligned. */
function BarLine({ kind, window, now, language, labelSlot = false }: { kind: "short" | "weekly"; window: UsageWindow | null; now: Date; language: Language; labelSlot?: boolean }) {
  if (!window) return null;
  const percent = clampPercent(window.remainingPercent);
  const label = kind === "short" ? "5h" : language === "en" ? "Wk" : "周";
  const pace = timeLeftPercent(window, now);
  return (
    <span className={`eq-barline${kind === "short" || labelSlot ? "" : " eq-barline--bare"}`} title={windowCountdown(kind, window, now, language)}>
      {kind === "short" ? <em>{label}</em> : labelSlot ? <em aria-hidden="true" /> : null}
      <QuotaBar percent={percent} pace={pace} label={`${label} ${percent}%`} />
      <b className={`eq-pct eq-pct--${quotaTier(percent)}`}>{percent}%</b>
      <small>{shortCountdown(window.resetsAt, now, language)}</small>
    </span>
  );
}

/**
 * Every source on one glance: official accounts with their 5h / weekly countdowns, relays with
 * their balance, and each one's subscription expiry (click to set; relay-reported dates are
 * automatic). Countdowns tick every minute; the data itself is the cache of the last round.
 */
export function EdgeQuotaSection({ quota, language, onSetExpiry, onSaveManual, onDeleteManual, look = EDGE_LOOK.quota, initialOpen, initialHidden, subsOpen }: { quota: EdgeQuota; language: Language; onSetExpiry?: (id: string, expiresAt: string | null) => void; onSaveManual?: (item: ManualSub) => void; onDeleteManual?: (id: string) => void; look?: QuotaLook; initialOpen?: boolean; initialHidden?: boolean; subsOpen?: boolean }) {
  const now = useMinuteNow(quota.now);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [open, setOpen] = useState(() => initialOpen ?? readEdgeSectionOpen("quota"));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    writeEdgeSectionOpen("quota", next);
  };
  // 全收起: only the title row (with a one-line summary) stays; the 简略/详细 switch above is still remembered.
  const [hidden, setHidden] = useState(() => initialHidden ?? readEdgeSectionOpen("quotaHidden"));
  const toggleHidden = () => {
    const next = !hidden;
    setHidden(next);
    writeEdgeSectionOpen("quotaHidden", next);
  };
  const rowProps = {
    role: "button" as const,
    tabIndex: 0,
    "aria-expanded": open,
    onClick: toggle,
    onKeyDown: (event: { key: string; target: unknown; currentTarget: unknown; preventDefault: () => void }) => {
      if ((event.key === "Enter" || event.key === " ") && event.target === event.currentTarget) { event.preventDefault(); toggle(); }
    },
  };
  const [subsShown, setSubsShown] = useState(() => subsOpen ?? readEdgeSectionOpen("subs"));
  const toggleSubs = () => {
    const next = !subsShown;
    setSubsShown(next);
    writeEdgeSectionOpen("subs", next);
  };
  const order = (id: string) => { const index = quota.descriptors.findIndex((item) => item.id === id); return index === -1 ? quota.descriptors.length : index; };
  const officials = [...quota.snapshots].sort((a, b) => order(a.provider) - order(b.provider));
  const relays = shownRelays(quota.extras?.relays, quota.extras?.expiry, now);
  const accent = (id: string) => quota.descriptors.find((item) => item.id === id)?.accentHex;
  const style = (hex: string | undefined) => (hex ? ({ "--provider-accent": hex } as CSSProperties) : undefined);
  const edit = onSetExpiry && quota.extras ? (id: string, title: string) => setEditing({ id, title }) : undefined;
  const name = (snapshot: ProviderSnapshot) => quota.descriptors.find((item) => item.id === snapshot.provider)?.displayName ?? snapshot.displayName;
  const gemini = geminiView(quota.extras?.gemini, language);
  if (officials.length === 0 && relays.length === 0 && !gemini && !quota.manual) return null;
  // The title says 周重置 only when no row shows a 5h window; a row that has one keeps its 5h tag.
  const shownOfficials = officials.filter((snapshot) => isSnapshotDisplayable(snapshot, now));
  const anyShort = shownOfficials.some((snapshot) => (open ? snapshot.shortWindow : snapshot.weeklyWindow ? null : snapshot.shortWindow));
  const anyWeekly = shownOfficials.some((snapshot) => snapshot.weeklyWindow);
  const weeklyOnly = anyWeekly && !anyShort;
  const title = hidden ? (language === "en" ? "Quota" : "额度") : language === "en" ? (weeklyOnly ? "Quota · weekly reset" : "Quota") : (weeklyOnly ? "额度 · 周重置" : "额度");
  // Date setting lives in the subscription list; a row only shows its chip when the end is near or past.
  const dated = (id: string) => Boolean(quota.extras?.expiry[id]?.expiresAt);
  const summary = subsSummary(quota.manual, now, language);
  const subsCount = summary.count + officials.filter((item) => dated(item.provider)).length + relays.filter((item) => dated(item.id)).length;
  const showSubs = Boolean(quota.manual) || Boolean(quota.extras);
  const alertChip = (id: string, label: string) => {
    if (!quota.extras || !subscriptionState(quota.extras.expiry[id]?.expiresAt, now, language)?.critical) return null;
    return <SubscriptionChip compact info={quota.extras.expiry[id]} now={now} language={language} onEdit={edit ? () => edit(id, label) : undefined} />;
  };
  const providerRow = (id: string, label: string, key: string, hex: string | undefined, relay: boolean) => (
    <div className={`eq-row eq-row--provider${relay ? " eq-row--relay" : ""}`} key={key} style={style(hex)}>
      <span className="eq-head">
        <i aria-hidden="true" />
        <strong>{label}</strong>
        <SubscriptionChip compact info={quota.extras?.expiry[id]} now={now} language={language} onEdit={edit ? () => edit(id, label) : undefined} />
      </span>
    </div>
  );
  return (
    <section className={`ep-quota ep-quota--${look}${open ? " is-open" : " is-collapsed"}`} aria-label={language === "en" ? "Quota" : "额度"}>
      <div className="eq-quota-bar">
        <button type="button" className="eq-section-toggle eq-quota-toggle" aria-expanded={!hidden} onClick={toggleHidden}>
          <span className="eq-caret" aria-hidden="true">{hidden ? "▸" : "▾"}</span>
          <strong>{title}</strong>
        </button>
        {showSubs ? (
          <button type="button" className={`eq-subs-toggle${subsShown ? " is-open" : ""}`} aria-expanded={subsShown} onClick={toggleSubs}>
            {language === "en" ? "Subs" : "订阅"}{" "}
            {summary.text && summary.critical ? <em className="is-critical">{summary.text}</em> : subsCount > 0 ? <em>{subsCount}</em> : null} ›
          </button>
        ) : null}
      </div>
      {/* Sources that cannot be read (or are signed out) stay out of the sidebar until they read again; their dates stay editable in the subscription list. */}
      {hidden ? null : shownOfficials.map((snapshot) => {
        const shown = isSnapshotDisplayable(snapshot, now);
        const chip = alertChip(snapshot.provider, name(snapshot));
        const age = snapshot.status === "ok" ? undefined : ageText(snapshot.updatedAt, now, language) ?? undefined;
        const unread = (
          <span className="eq-line eq-line--unread" title={[age, snapshot.message].filter(Boolean).join(" · ") || undefined}><span>{snapshot.status === "signed_out" ? (language === "en" ? "Not signed in" : "官号未登录") : (language === "en" ? "Unreadable" : "读不到")}</span></span>
        );
        const head = (
          <span className="eq-head">
            <i aria-hidden="true" />
            <strong>{name(snapshot)}</strong>
            {chip}
          </span>
        );
        const Line = look === "bars" ? BarLine : WindowLine;
        if (!open) return (
          <div {...rowProps} className={`eq-row eq-row--collapsed${snapshot.status === "ok" ? "" : " eq-row--stale"}`} key={snapshot.provider} style={style(accent(snapshot.provider))} title={age}>
            <span className="eq-head">
              <i aria-hidden="true" />
              <strong>{name(snapshot)}</strong>
            </span>
            {shown ? (
              <Line kind={snapshot.weeklyWindow ? "weekly" : "short"} window={snapshot.weeklyWindow ?? snapshot.shortWindow} now={now} language={language} labelSlot={anyShort} />
            ) : unread}
            {chip}
          </div>
        );
        return (
        <div {...rowProps} className={`eq-row${snapshot.status === "ok" ? "" : " eq-row--stale"}`} key={snapshot.provider} style={style(accent(snapshot.provider))} title={age}>
          {head}
          {shown ? (
            <>
              <Line kind="short" window={snapshot.shortWindow} now={now} language={language} labelSlot={anyShort} />
              <Line kind="weekly" window={snapshot.weeklyWindow} now={now} language={language} labelSlot={anyShort} />
            </>
          ) : unread}
        </div>
        );
      })}
      {hidden ? null : relays.map((relay) => {
        const daily = dailyQuota(relay.daily, now, language);
        const head = (
          <span className="eq-head">
            <i aria-hidden="true" />
            <strong>{relay.displayName}</strong>
            {alertChip(relay.id, relay.displayName)}
          </span>
        );
        if (!open) return (
          <div {...rowProps} className={`eq-row eq-row--relay eq-row--collapsed${relay.status === "ok" ? "" : " eq-row--stale"}`} key={relay.id} style={style(accent(relay.id.replace(/-relay$/, "")))}>
            {head}
            <span className="eq-relay-summary" title={daily ? `${language === "en" ? "Today" : "今日剩余"} ${daily.amount} / ${daily.limit}${daily.reset ? ` · ${daily.reset}` : ""}` : relay.message ?? undefined}>
              <em>{daily ? (language === "en" ? "Today" : "今日") : (language === "en" ? "Bal." : "余额")}</em>
              <b className={`eq-balance${daily?.empty ? " eq-pct--critical" : ""}`}>{daily ? daily.amount : formatBalance(relay.balance)}</b>
              {daily ? <small>/{daily.limit}</small> : null}
            </span>
          </div>
        );
        return (
        <div {...rowProps} className={`eq-row eq-row--relay${relay.status === "ok" ? "" : " eq-row--stale"}`} key={relay.id} style={style(accent(relay.id.replace(/-relay$/, "")))}>
          {head}
          {daily && look !== "text" && relay.daily ? (
            <span className="eq-barline eq-barline--relay" title={`${language === "en" ? "Today" : "今日剩余"} ${daily.amount} / ${daily.limit}${daily.reset ? ` · ${daily.reset}` : ""}`}>
              <em>{language === "en" ? "Today" : "今日"}</em>
              <QuotaBar percent={clampPercent(relay.daily.limit > 0 ? (relay.daily.remaining / relay.daily.limit) * 100 : 0)} label={daily.amount} />
              <b className={`eq-balance${daily.empty ? " eq-pct--critical" : ""}`}>{daily.amount}</b>
              <small>/{daily.limit}</small>
            </span>
          ) : daily ? (
            <span className="eq-line">
              <span>{language === "en" ? `Today (cap ${daily.limit})` : `今日剩余（上限 ${daily.limit}）`}{daily.reset ? ` · ${daily.reset}` : ""}</span>
              <b className={`eq-balance${daily.empty ? " eq-pct--critical" : ""}`}>{daily.amount}</b>
            </span>
          ) : look !== "text" ? (
            <span className="eq-barline eq-barline--relay" title={relay.message ?? undefined}>
              <em>{language === "en" ? "Bal." : "余额"}</em>
              <span className="eq-bar eq-bar--none" aria-hidden="true" />
              <b className="eq-balance">{formatBalance(relay.balance)}</b>
              <small />
            </span>
          ) : (
            <span className="eq-line">
              <span>{language === "en" ? "Balance" : "余额"}</span>
              <b className="eq-balance" title={relay.message ?? undefined}>{formatBalance(relay.balance)}</b>
            </span>
          )}
        </div>
        );
      })}
      {gemini && !hidden ? (
        <div {...rowProps} className={`eq-row eq-row--relay eq-row--gemini${open ? "" : " eq-row--collapsed"}${gemini.stale ? " eq-row--stale" : ""}`} key="gemini" style={style("#4285f4")} title={gemini.title}>
          <span className="eq-head">
            <i aria-hidden="true" />
            <strong>Gemini</strong>
          </span>
          {open ? (
            <span className="eq-line">
              <span>{language === "en" ? "Balance" : "余额"}</span>
              <b className={`eq-balance${gemini.low ? " eq-pct--critical" : ""}`}>{gemini.balance}</b>
              <small>{language === "en" ? "Month" : "本月"} {gemini.month}</small>
            </span>
          ) : (
            <span className="eq-relay-summary">
              <em>{language === "en" ? "Bal." : "余额"}</em>
              <b className={`eq-balance${gemini.low ? " eq-pct--critical" : ""}`}>{gemini.balance}</b>
              <small>{language === "en" ? "mo." : "本月"} {gemini.month}</small>
            </span>
          )}
        </div>
      ) : null}
      {showSubs ? (
        <ManualSubsGroup subs={quota.manual ?? []} now={now} language={language} open={subsShown} onSave={onSaveManual} onDelete={onDeleteManual} openId={quota.openManualEditor}>
          {quota.extras ? [
            ...officials.map((snapshot) => providerRow(snapshot.provider, name(snapshot), snapshot.provider, accent(snapshot.provider), false)),
            ...relays.map((relay) => providerRow(relay.id, relay.displayName, relay.id, accent(relay.id.replace(/-relay$/, "")), true)),
          ] : null}
        </ManualSubsGroup>
      ) : null}
      {editing && quota.extras && onSetExpiry ? (
        <ExpiryPicker
          title={editing.title}
          info={quota.extras.expiry[editing.id]}
          now={now}
          language={language}
          onPick={(value) => { onSetExpiry(editing.id, value); setEditing(null); }}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  );
}

/** Motion layered under a busy row (behind its text): blue while working, slower violet while it waits on a helper. */
function RowLayer({ look }: { look: WorkingLook }) {
  return look === "aurora" ? <span className="ep-aurora" aria-hidden="true" /> : null;
}

/** Second line of a background row: what is running, which part went silent, and when anything last moved. */
function BgList({ item, nowSeconds, language }: { item: ClaudeWindow; nowSeconds: number; language: Language }) {
  const t = copy[language];
  if (item.bgHealth === "gone") return <span className="ep-bglist"><span className="bad">{t.bgGoneLine(item.external ?? "")}</span></span>;
  const jobs = item.jobs ?? [];
  const groups = bgGroups(jobs, nowSeconds, language);
  const recent = bgRecentText(jobs, nowSeconds, language);
  return (
    <span className="ep-bglist">
      {groups.map((group) => group.quietFor ? <span key={group.kind} className="warn">{t.bgQuietFor(group.label, group.quietFor)}</span> : <span key={group.kind}>{group.label}</span>)}
      {recent ? <span>{recent}</span> : null}
    </span>
  );
}

const MAX_BEADS = 4;

/** One bead per background job (at most four, then "+N"): violet and pulsing, amber and still when silent, a red ring when lost. */
function Beads({ item }: { item: ClaudeWindow }) {
  const gone = item.bgHealth === "gone";
  const jobs = item.jobs ?? [];
  const count = gone ? 1 : jobs.length;
  if (count === 0) return null;
  const shown = Math.min(count, MAX_BEADS);
  return (
    <span className="ep-beads" aria-hidden="true">
      {Array.from({ length: shown }, (_, index) => <i key={index} className={gone ? "bad" : jobs[index]?.health === "quiet" ? "warn" : undefined} />)}
      {count > MAX_BEADS ? <em>+{count - MAX_BEADS}</em> : null}
    </span>
  );
}

/** Header tallies, most urgent first; idle windows only count toward the total. */
const COUNTED: ClaudeWindowState[] = ["needsYou", "approval", "external", "working"];
/** Silent or lost background windows count with 等你 (red). */
const counts = (windows: ClaudeWindow[], state: ClaudeWindowState) => windows.filter((item) => summaryState(item) === state).length;

const PREVIEW_LAUNCH = [
  { id: "不渡", menu: true, lines: [{ name: "灵龟庄园", paused: false, color: "#E4FFFF" }, { name: "总装", paused: false, color: "" }, { name: "皮影", paused: true, color: "" }] },
  { id: "工具间", menu: true, lines: [{ name: "工具间", paused: false, color: "" }] },
];

/**
 * The right sidebar ("dispatch desk"): away-mode switch, then every Claude window with its state,
 * background jobs, what it waits on and the last thing the user asked it. The Rust cursor loop
 * shows, hides, sizes and positions the window (full work-area height); this component slides
 * in/out, keeps its data fresh while open, and owns the pin button and the width drag handle.
 */
export function EdgePanel({ preview }: Props) {
  const quotaLook = preview?.quotaLook ?? EDGE_LOOK.quota;
  const workingLook = preview?.workingLook ?? EDGE_LOOK.working;
  const externalLook = preview?.externalLook ?? EDGE_LOOK.external;
  const [report, setReport] = useState<ClaudeWindowsReport>(preview?.report ?? { windows: [], machine: { unity: 0, codex: 0 } });
  const [open, setOpen] = useState(Boolean(preview));
  const [language, setLanguage] = useState<Language>(preview?.language ?? "zh-CN");
  const [nowSeconds, setNowSeconds] = useState(preview?.nowSeconds ?? Math.floor(Date.now() / 1000));
  const [message, setMessage] = useState<string | null>(preview?.message ?? null);
  const [pinned, setPinned] = useState(preview?.pinned ?? false);
  const [windowed, setWindowed] = useState(false);
  const [font, setFont] = useState(100);
  const [fontOpen, setFontOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLSpanElement>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [sort, setSort] = useState<WindowsSort>(() => preview?.sort ?? readWindowsSort());
  const chooseSort = () => {
    const next: WindowsSort = sort === "state" ? "project" : "state";
    setSort(next);
    writeWindowsSort(next);
  };
  const [left, setLeft] = useState(preview?.left ?? false);
  const [away, setAway] = useState<boolean | null>(preview?.away ?? (preview ? false : null));
  const [awayBusy, setAwayBusy] = useState(false);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number; width: number; frame: number | null } | null>(null);
  const [machine, setMachine] = useState<MachineStatus | null>(preview?.machine ?? null);
  const [butler, setButler] = useState<ButlerStatus | null>(preview?.butler ?? null);
  const [board, setBoard] = useState<BoardData | null>(preview?.board ?? null);
  const [drawer, setDrawer] = useState<DrawerState>(preview?.drawer ?? (preview?.tab === "tasks" ? "half" : "closed"));
  const drawerOpen = drawer !== "closed";
  const [notice, setNotice] = useState<BoardNotice | null>(null);
  const [quota, setQuota] = useState<EdgeQuota>(preview?.quota ?? { snapshots: [], extras: null, descriptors: [] });
  const t = copy[language];

  // Quota block: read the cache (never a new quota request) on open and every minute after;
  // relays and expiry dates also arrive by event whenever Rust changes them.
  useEffect(() => {
    if (preview || !open) return;
    let cancelled = false;
    void fetchProviderDescriptors().then((descriptors) => { if (!cancelled) setQuota((current) => ({ ...current, descriptors })); }).catch(() => undefined);
    void fetchQuotaExtras().then((extras) => { if (!cancelled) setQuota((current) => ({ ...current, extras })); }).catch(() => undefined);
    void fetchManualSubs().then((manual) => { if (!cancelled) setQuota((current) => ({ ...current, manual })); }).catch(() => undefined);
    const readSnapshots = () => void fetchCachedSnapshots().then((snapshots) => { if (!cancelled) setQuota((current) => ({ ...current, snapshots })); }).catch(() => undefined);
    readSnapshots();
    const timer = window.setInterval(readSnapshots, 60_000);
    let cleanup: () => void = () => {};
    void listenQuotaExtras((extras) => setQuota((current) => ({ ...current, extras }))).then((off) => { if (cancelled) off(); else cleanup = off; }).catch(() => undefined);
    let cleanupSnapshots: () => void = () => {};
    void listenSnapshots((snapshots) => setQuota((current) => ({ ...current, snapshots }))).then((off) => { if (cancelled) off(); else cleanupSnapshots = off; }).catch(() => undefined);
    return () => { cancelled = true; window.clearInterval(timer); cleanup(); cleanupSnapshots(); };
  }, [open, preview]);

  const saveExpiry = (id: string, expiresAt: string | null) => {
    if (preview) return;
    void setSubscriptionExpiry(id, expiresAt).then((extras) => setQuota((current) => ({ ...current, extras }))).catch((error: unknown) => setMessage(String(error)));
  };

  const saveManual = (item: ManualSub) => {
    void saveManualSub(item).then((manual) => setQuota((current) => ({ ...current, manual }))).catch((error: unknown) => setMessage(String(error)));
  };
  const removeManual = (id: string) => {
    void deleteManualSub(id).then((manual) => setQuota((current) => ({ ...current, manual }))).catch((error: unknown) => setMessage(String(error)));
  };

  useEffect(() => {
    if (preview) return;
    let cleanup: () => void = () => {};
    let cancelled = false;
    const refreshSettings = () => {
      void getPreferences().then((prefs) => setLanguage(normalizeLanguage(prefs.language))).catch(() => undefined);
      void getEdgeSettings().then((value) => { setPinned(value.pinned); setWindowed(value.windowed); setLeft(value.left); setFont(value.font); }).catch(() => undefined);
    };
    refreshSettings();
    void listenEdgePanel((value) => {
      setOpen(value);
      if (value) {
        setMessage(null);
        refreshSettings();
      }
    }).then((off) => { if (cancelled) off(); else cleanup = off; }).catch(() => undefined);
    let cleanupPin: () => void = () => {};
    void listenEdgePin((value) => { setPinned(value.pinned); setWindowed(value.windowed); }).then((off) => { if (cancelled) off(); else cleanupPin = off; }).catch(() => undefined);
    let cleanupSide: () => void = () => {};
    void listenEdgeSide(setLeft).then((off) => { if (cancelled) off(); else cleanupSide = off; }).catch(() => undefined);
    return () => { cancelled = true; cleanup(); cleanupPin(); cleanupSide(); };
  }, [preview]);

  // Fresh data only while open (pinned = always): first read immediately, then every 2 s.
  useEffect(() => {
    if (preview || !open) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const value = await fetchClaudeWindows();
        if (!cancelled) setReport(value);
      } catch {
        // Keep the last list.
      } finally {
        if (!cancelled) {
          setNowSeconds(Math.floor(Date.now() / 1000));
          timer = window.setTimeout(() => void poll(), WINDOWS_POLL_MS);
        }
      }
    };
    void poll();
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [open, preview]);

  // Task board: re-reads the JSON every minute while the panel is open (red dot on the tab).
  useEffect(() => {
    if (preview || !open) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const result = await fetchBoard(false);
        if (!cancelled && result.data) setBoard(result.data);
      } catch {
        // Keep the last data.
      } finally {
        if (!cancelled) timer = window.setTimeout(() => void poll(), BOARD_POLL_MS);
      }
    };
    void poll();
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [open, preview]);

  // Opening the task drawer runs the collector once so the cards are fresh.
  useEffect(() => {
    if (preview || !open || !drawerOpen) return;
    let cancelled = false;
    void fetchBoard(true).then((result) => { if (!cancelled && result.data) setBoard(result.data); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [open, preview, drawerOpen]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // This Mac: same probe as the orb card, polled only while the panel is open.
  useEffect(() => {
    if (preview || !open) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const value = await fetchMachineStatus();
        if (!cancelled) setMachine((previous) => mergeMachineStatus(previous, value));
      } catch {
        // Keep the last reading.
      }
      try {
        const value = await fetchButlerStatus();
        if (!cancelled) setButler((previous) => mergeButlerStatus(previous, value));
      } catch {
        // Keep the last butler reading.
      } finally {
        if (!cancelled) timer = window.setTimeout(() => void poll(), MACHINE_POLL_MS);
      }
    };
    void poll();
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [open, preview]);

  useEffect(() => {
    if (preview || !open) return;
    let cancelled = false;
    const read = () => void getAwayMode().then((value) => { if (!cancelled) setAway(value); }).catch(() => undefined);
    read();
    const timer = window.setInterval(read, AWAY_POLL_MS);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [open, preview]);

  useEffect(() => {
    if (preview) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") void edgePanelClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview]);

  // The 「⋯」 menu closes on a press outside it or on Esc (Esc then does not also close the panel).
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setMenuOpen(false); } };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown, true); window.removeEventListener("keydown", onKey, true); };
  }, [menuOpen]);

  const sorted = useMemo(() => sortWindows(report.windows), [report.windows]);
  const groups = useMemo(() => (sort === "project" ? groupByProject(report.windows) : []), [report.windows, sort]);
  const waiting = sorted.filter((item) => summaryState(item) === "needsYou").length;
  const machineBackground = report.machine.unity + report.machine.codex;
  const machineTitle = machineJobsText(report.machine, language) ?? undefined;

  const activate = (tty: string) => {
    if (preview) return;
    void focusTerminalTab(tty).then((result) => {
      const text = focusMessage(result, language);
      if (text) setMessage(text);
      else void edgePanelClose();
    });
  };

  // Three modes (user 10-14): slide out on hover, pinned above everything, or an ordinary window
  // that a report page can cover. The pin and window buttons each toggle their mode on or off.
  const chooseMode = (nextPinned: boolean, nextWindowed: boolean) => {
    const before = { pinned, windowed };
    setPinned(nextPinned);
    setWindowed(nextPinned && nextWindowed);
    if (preview) return;
    void setEdgeMode(nextPinned, nextWindowed)
      .then((value) => { setPinned(value.pinned); setWindowed(value.windowed); })
      .catch(() => { setPinned(before.pinned); setWindowed(before.windowed); });
  };
  const mode = edgeModeOf(pinned, windowed);
  const cycleMode = () => {
    const next = nextEdgeMode(mode);
    chooseMode(next !== "slide", next === "window");
  };

  const changeFont = (delta: number) => {
    const next = Math.min(EDGE_MAX_FONT, Math.max(EDGE_MIN_FONT, font + delta));
    if (next === font) return;
    setFont(next);
    if (preview) return;
    void setEdgeFont(next).then((value) => setFont(value.font)).catch(() => undefined);
  };

  const chooseAway = (next: boolean) => {
    if (away === next || awayBusy) return;
    if (preview) { setAway(next); return; }
    setAwayBusy(true);
    setAway(next);
    void setAwayMode(next)
      .then((value) => { setAway(value); setMessage(null); })
      .catch((error: unknown) => { setAway(!next); setMessage(String(error)); })
      .finally(() => setAwayBusy(false));
  };

  // Width: on the right the window is right-anchored, so dragging its inner (left) edge left widens
  // it; on the left it is the mirror. Screen coordinates stay stable while the window moves.
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const width = clampEdgeWidth(event.currentTarget.parentElement?.getBoundingClientRect().width || window.innerWidth);
    drag.current = { startX: event.screenX, startWidth: width, width, frame: null };
    setResizing(true);
  };
  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    state.width = clampEdgeWidth(state.startWidth + (left ? event.screenX - state.startX : state.startX - event.screenX));
    if (state.frame === null) {
      state.frame = window.requestAnimationFrame(() => {
        state.frame = null;
        if (!preview) void setEdgeWidth(state.width, false).catch(() => undefined);
      });
    }
  };
  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    drag.current = null;
    setResizing(false);
    if (state.frame !== null) window.cancelAnimationFrame(state.frame);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (!preview) void setEdgeWidth(state.width, true).catch(() => undefined);
  };

  const modeLabel = t.edgeModeLabel(t.edgeModeName[mode], t.edgeModeName[nextEdgeMode(mode)]);
  const renderRow = (item: ClaudeWindow) => {
          const kind = windowKind(item);
          const alert = kind === "bgQuiet" || kind === "bgGone";
          const jobs = item.jobs ?? [];
          const bgRow = item.state === "external" && (jobs.length > 0 || kind === "bgGone");
          const minutes = showsDuration(item.state) ? formatRunTime(alert ? bgSilentSince(item) : item.since, nowSeconds, language) : null;
          const tier = alert ? 0 : durationTier(item.state, item.since, nowSeconds);
          const tint = tier > 0 ? DURATION_TIERS[tier - 1] : null;
          const tintStyle = tint ? ({ "--dur-a": `${Math.round(tint.light * 100)}%`, "--dur-a-dark": `${Math.round(tint.dark * 100)}%` } as CSSProperties) : undefined;
          return (
            <button type="button" key={item.tty} className={`ep-row ep-row--${kind === "bgQuiet" ? "stuck" : kind === "bgGone" ? "gone" : item.state}${tint ? ` ep-row--tier-${tier}` : ""}${item.lead ? " ep-row--lead" : ""}`} style={tintStyle} title={bgRow && item.lastPrompt ? item.lastPrompt : undefined} onClick={() => activate(item.tty)}>
              {item.state === "working" ? <RowLayer look={workingLook} /> : kind === "external" ? <RowLayer look={externalLook} /> : null}
              <i className={`ep-dot ep-dot--${kind === "bgQuiet" ? "stuck" : kind === "bgGone" ? "gone" : item.state}`} aria-hidden="true" />
              <span className="ep-main">
                <span className="ep-line">
                  {item.lead ? <Crown className="ep-lead-mark" size={12} weight="fill" aria-label={t.leadWindow} /> : null}
                  {isCodexWindow(item) ? <span className="ep-agent">Codex</span> : null}
                  <strong>{item.name}</strong>
                  <span className="ep-state">{stateText(item, language)}{minutes ? <b className={isLongRunning(item.state, alert ? bgSilentSince(item) : item.since, nowSeconds) ? "ep-long" : undefined}>{minutes}</b> : null}</span>
                  {bgRow ? <Beads item={item} /> : item.background > 0 ? <span className="ep-pill">{t.windowsBackground(item.background)}</span> : null}
                </span>
                {bgRow ? <BgList item={item} nowSeconds={nowSeconds} language={language} /> : item.lastPrompt && item.state !== "idle" && item.state !== "external" ? <span className="ep-prompt">{item.lastPrompt}</span> : null}
              </span>
            </button>
          );
          };

  return (
    <main className={`edge-panel${left ? " is-left" : ""} ep-work--${workingLook} ep-ext--${externalLook}${open ? " is-open" : ""}${pinned ? " is-pinned" : ""}${resizing ? " is-resizing" : ""}${preview?.dark ? " edge-panel--dark" : ""}`} aria-label={t.windowsRegion}
      onPointerDownCapture={windowed && !preview ? () => void edgeBringFront().catch(() => undefined) : undefined}>
      <div className="ep-resize" role="separator" aria-orientation="vertical" aria-label={t.edgeResize} title={t.edgeResize}
        onPointerDown={startResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize} />
      {notice ? <p className={`ep-message ep-notice${notice.ok ? " is-ok" : ""}`} role="status">{notice.text}</p> : null}
        <section className={`ep-away${away ? " is-away" : ""}`} aria-label={t.awayLabel}>
          <div className="ep-away-switch" role="radiogroup" aria-label={t.awayLabel}>
            <button type="button" role="radio" aria-checked={away === false} className={`ep-away-option${away === false ? " is-on" : ""}`} disabled={awayBusy} onClick={() => chooseAway(false)}>{t.awayHome}</button>
            <button type="button" role="radio" aria-checked={away === true} className={`ep-away-option ep-away-option--out${away === true ? " is-on" : ""}`} disabled={awayBusy} onClick={() => chooseAway(true)}>{t.awayOut}</button>
          </div>
          {/* At home is the default and needs no note (Kimi review 10-14); away says what it changes. */}
          {preview && !preview.machine ? null : <EdgeMachine status={machine} language={language} initialOpen={preview?.machineOpen} butler={butler} nowSeconds={preview?.nowSeconds} onRunButler={() => { setButler((previous) => (previous ? { ...previous, running: true } : previous)); void runButlerNow().catch(() => undefined); }} onOpenReport={() => { void openButlerReport().catch(() => undefined); }} />}
          {away ? <p className="ep-away-note">{t.awayOutNote}</p> : null}
        </section>
        <EdgeQuotaSection quota={quota} language={language} look={quotaLook} initialOpen={preview?.quotaOpen} initialHidden={preview?.quotaHidden} subsOpen={preview?.subsOpen} onSetExpiry={preview ? undefined : saveExpiry} onSaveManual={preview ? undefined : saveManual} onDeleteManual={preview ? undefined : removeManual} />
        <header className="ep-header">
          <strong className="ep-counts" title={t.edgeHeader(sorted.length, waiting)} aria-label={t.edgeHeader(sorted.length, waiting)}>
            <span className="ep-count"><TerminalWindow size={14} weight="bold" aria-hidden="true" />{sorted.length}</span>
            {COUNTED.map((state) => {
              const count = counts(sorted, state);
              return count ? <span key={state} className={`ep-count ep-count--${state}`}><i className={`ep-dot ep-dot--${state}`} aria-hidden="true" />{count}</span> : null;
            })}
            {machineBackground > 0 ? <span className="ep-count ep-count--bg" title={machineTitle}>{t.machineBackground} {machineBackground}</span> : null}
          </strong>
          <button type="button" className={`ep-pin ep-launch-toggle${launchOpen ? " is-open" : ""}`} aria-expanded={launchOpen} aria-label={t.launchOpen} title={t.launchOpen} onClick={() => setLaunchOpen((value) => !value)}>
            <Plus size={15} weight="bold" aria-hidden="true" />
          </button>
          <span className="ep-menu-wrap" ref={menuRef}>
            <button type="button" className={`ep-pin ep-menu-toggle${menuOpen ? " is-open" : ""}${mode !== "slide" ? " is-on" : ""}`} aria-haspopup="menu" aria-expanded={menuOpen} aria-label={t.edgeMore} title={t.edgeMore} onClick={() => setMenuOpen((value) => !value)}>
              <DotsThree size={16} weight="bold" aria-hidden="true" />
            </button>
            {menuOpen ? (
              <div className="ep-menu" role="menu">
                <button type="button" role="menuitem" className={`ep-menu-item ep-sort-toggle${sort === "project" ? " is-on" : ""}`} aria-label={sort === "project" ? t.sortByProject : t.sortByState} onClick={() => { chooseSort(); setMenuOpen(false); }}>
                  <FolderSimple size={14} weight={sort === "project" ? "fill" : "regular"} aria-hidden="true" /><span>{sort === "project" ? t.sortByProject : t.sortByState}</span>
                </button>
                <button type="button" role="menuitem" className={`ep-menu-item ep-font-toggle${fontOpen ? " is-open" : ""}`} aria-expanded={fontOpen} aria-label={t.edgeFont} onClick={() => { setFontOpen((value) => !value); setMenuOpen(false); }}>
                  <TextAa size={14} weight="bold" aria-hidden="true" /><span>{t.edgeFont}</span>
                </button>
                <button type="button" role="menuitem" className={`ep-menu-item ep-mode ep-mode--${mode}${mode === "slide" ? "" : " is-on"}`} aria-label={modeLabel} title={modeLabel} data-mode={mode} onClick={() => { cycleMode(); setMenuOpen(false); }}>
                  {mode === "window" ? <AppWindow size={14} weight="fill" aria-hidden="true" /> : <PushPin size={14} weight={mode === "pin" ? "fill" : "regular"} aria-hidden="true" />}<span>{t.edgeModeName[mode]}</span>
                </button>
              </div>
            ) : null}
          </span>
        </header>
        {fontOpen ? (
          <div className="ep-font" role="group" aria-label={t.edgeFont}>
            <button type="button" className="ep-pin" aria-label={t.edgeFontSmaller} title={t.edgeFontSmaller} disabled={font <= EDGE_MIN_FONT} onClick={() => changeFont(-10)}>
              <Minus size={13} weight="bold" aria-hidden="true" />
            </button>
            <input type="range" min={EDGE_MIN_FONT} max={EDGE_MAX_FONT} step={10} value={font} aria-label={t.edgeFont}
              onChange={(event) => changeFont(Number(event.currentTarget.value) - font)} />
            <button type="button" className="ep-pin" aria-label={t.edgeFontLarger} title={t.edgeFontLarger} disabled={font >= EDGE_MAX_FONT} onClick={() => changeFont(10)}>
              <Plus size={13} weight="bold" aria-hidden="true" />
            </button>
            <span className="ep-font-value">{font}%</span>
          </div>
        ) : null}
        {launchOpen ? <LaunchMenu language={language} preview={preview ? PREVIEW_LAUNCH : undefined} onDone={(text) => { setLaunchOpen(false); setMessage(text); }} /> : null}
        {message ? <p className="ep-message" role="status">{message}</p> : null}
        <div className="ep-rows">
          {sorted.length === 0 ? <p className="ep-empty">{t.edgeEmpty}</p> : sort === "project" ? groups.map((group) => (
            <section key={group.project ?? "-other"} className="ep-group" aria-label={group.project ?? t.sortOther}>
              <h3 className="ep-group-head"><span>{group.project ?? t.sortOther}</span><small>{group.windows.length}</small></h3>
              {group.windows.map(renderRow)}
            </section>
          )) : sorted.map(renderRow)}
        </div>
      <TaskDock data={board} language={language} hidden={drawerOpen} onOpen={() => setDrawer("half")} />
      <TaskDrawer state={drawer} left={left} onState={setDrawer}>
        <BoardTab data={board} language={language} full={drawer === "full"} today={preview ? new Date(preview.nowSeconds * 1000) : undefined}
          onData={setBoard} onNotice={setNotice} onSent={() => setDrawer("closed")} onToggleFull={() => setDrawer(drawer === "full" ? "half" : "full")} onClose={() => setDrawer("closed")} />
      </TaskDrawer>
    </main>
  );
}
