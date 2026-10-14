import type { ClaudeWindow, ClaudeWindowState, FocusTabResult, Language, MachineJobs } from "../types";
import { copy } from "./i18n";

/** Strip display mode: A = one dot per window, B = one row per window. */
export type WindowsMode = "dots" | "list";
/** Sidebar list order: by state, or grouped by project. */
export type WindowsSort = "state" | "project";
/** Orb sizes offered in the orb's right-click menu. */
export type OrbSize = "small" | "medium" | "large";
/** A user-dragged strip size; `null` = automatic (fits the content). */
export type StripSize = { width: number; height: number } | null;

export const WINDOWS_MODE_KEY = "cc-quota:windows-mode";
export const ORB_SIZE_KEY = "cc-quota:orb-size";
export const STRIP_SIZE_KEY = "cc-quota:strip-size";
export const WINDOWS_SORT_KEY = "cc-quota:windows-sort";
export const WINDOWS_POLL_MS = 2_000;

/** Order (user 10-14): waiting on you, permission prompts, then idle (free to take a job), external jobs, and plain work last. */
const STATE_RANK: Record<ClaudeWindowState, number> = { needsYou: 0, approval: 1, idle: 2, external: 3, working: 4 };
export const STATE_ORDER: ClaudeWindowState[] = ["needsYou", "approval", "external", "working", "idle"];

/**
 * Urgency order; within a state the one that has waited longest comes first (oldest `since`),
 * inferred-idle (`since: null`) after timed ones, then by name so the order is stable.
 */
export function sortWindows(windows: ClaudeWindow[]): ClaudeWindow[] {
  return [...windows].sort((a, b) =>
    STATE_RANK[a.state] - STATE_RANK[b.state]
    || (a.since ?? Number.POSITIVE_INFINITY) - (b.since ?? Number.POSITIVE_INFINITY)
    || a.name.localeCompare(b.name, "zh-CN")
    || a.tty.localeCompare(b.tty));
}

/** Minutes are shown for work in progress, external jobs and windows waiting on the user. */
export function showsMinutes(state: ClaudeWindowState): boolean {
  return state === "working" || state === "needsYou" || state === "external";
}

export function formatWaitMinutes(since: number | null, nowSeconds: number, language: Language): string | null {
  if (since === null) return null;
  const minutes = Math.max(0, Math.floor((nowSeconds - since) / 60));
  if (minutes === 0) return language === "en" ? "now" : "刚刚";
  if (minutes < 60) return language === "en" ? `${minutes}m` : `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  return language === "en" ? `${hours}h` : `${hours}小时`;
}

/** Sidebar placement: slides out on hover, pinned on top, or an ordinary window. One button cycles them. */
export type EdgeMode = "slide" | "pin" | "window";
export function edgeModeOf(pinned: boolean, windowed: boolean): EdgeMode {
  return !pinned ? "slide" : windowed ? "window" : "pin";
}
export function nextEdgeMode(mode: EdgeMode): EdgeMode {
  return mode === "slide" ? "pin" : mode === "pin" ? "window" : "slide";
}

/** Which side of the idle fold a state sits on: rows ranked before idle, and the rest. */
export function isBeforeIdle(state: ClaudeWindowState): boolean {
  return STATE_RANK[state] < STATE_RANK.idle;
}

/**
 * The longer a window has been in a state, the denser its row tint. Tier 0 (under the first
 * threshold) has none. Edit this table to retune: `minutes` = where the tier starts, `alpha` =
 * tint strength on a light / dark panel (the colour is the state's own).
 */
export const DURATION_TIERS: ReadonlyArray<{ minutes: number; light: number; dark: number }> = [
  { minutes: 15, light: 0.06, dark: 0.1 },
  { minutes: 30, light: 0.1, dark: 0.16 },
  { minutes: 60, light: 0.15, dark: 0.22 },
  { minutes: 120, light: 0.21, dark: 0.29 },
];
/** From this many minutes on, the duration text turns amber. */
export const DURATION_AMBER_MINUTES = 60;

/** States whose rows get the duration tint and text; idle shows neither. */
export function showsDuration(state: ClaudeWindowState): boolean {
  return state !== "idle";
}

/** 0 = no tint, 1..DURATION_TIERS.length = deeper and deeper. */
export function durationTier(state: ClaudeWindowState, since: number | null, nowSeconds: number): number {
  if (!showsDuration(state) || since === null) return 0;
  const minutes = Math.max(0, Math.floor((nowSeconds - since) / 60));
  let tier = 0;
  DURATION_TIERS.forEach((item, index) => { if (minutes >= item.minutes) tier = index + 1; });
  return tier;
}

export function isLongRunning(state: ClaudeWindowState, since: number | null, nowSeconds: number): boolean {
  return showsDuration(state) && since !== null && nowSeconds - since >= DURATION_AMBER_MINUTES * 60;
}

/** Row-end duration: "47分", "1时20分", "12时" (10 hours and up drop the minutes). */
export function formatRunTime(since: number | null, nowSeconds: number, language: Language): string | null {
  if (since === null) return null;
  const minutes = Math.max(0, Math.floor((nowSeconds - since) / 60));
  if (minutes < 60) return formatWaitMinutes(since, nowSeconds, language);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const unit = language === "en" ? { h: "h", m: "m" } : { h: "时", m: "分" };
  return hours >= 10 || rest === 0 ? `${hours}${unit.h}` : `${hours}${unit.h}${rest}${unit.m}`;
}

/** Full state words, e.g. "等你" or "等外援·出图". */
export function stateText(item: ClaudeWindow, language: Language): string {
  const t = copy[language];
  return item.state === "external" && item.external ? t.windowExternal(item.external) : t.windowState[item.state];
}

/** Compact state words for a narrow row: the external tag alone ("出图") stands for 等外援. */
export function shortStateText(item: ClaudeWindow, language: Language): string {
  return item.state === "external" && item.external ? item.external : copy[language].windowStateShort[item.state];
}

/** Tooltip / caption text, e.g. "总装 · 等你 · 3分 · 后台 2". */
/** Codex CLI terminals get a small "Codex" tag; everything else is a Claude window. */
export function isCodexWindow(item: ClaudeWindow): boolean {
  return item.agent === "codex";
}

export function windowLabel(item: ClaudeWindow, nowSeconds: number, language: Language): string {
  const t = copy[language];
  const minutes = showsMinutes(item.state) ? formatWaitMinutes(item.since, nowSeconds, language) : null;
  const background = item.background > 0 ? t.windowsBackground(item.background) : null;
  return [isCodexWindow(item) ? "Codex" : null, item.name, stateText(item, language), minutes, background].filter(Boolean).join(" · ");
}

/** The most urgent non-empty state and its count, e.g. "等你 2"; `""` with no windows. */
export function windowsSummary(windows: ClaudeWindow[], language: Language): string {
  const t = copy[language];
  for (const state of STATE_ORDER) {
    const count = windows.filter((item) => item.state === state).length;
    if (count > 0) return t.windowsSummary(state, count);
  }
  return "";
}

/** "全机后台：Unity 1 · Codex 2", or `null` when nothing runs (the line is then left out). */
export function machineJobsText(machine: MachineJobs | null, language: Language): string | null {
  if (!machine || (machine.unity === 0 && machine.codex === 0)) return null;
  return copy[language].windowsMachine(machine.unity, machine.codex);
}

export function focusMessage(result: FocusTabResult, language: Language): string | null {
  const t = copy[language];
  if (result === "ok") return null;
  if (result === "denied") return t.windowsFocusDenied;
  if (result === "notfound") return t.windowsFocusNotFound;
  if (result === "notrunning") return t.windowsFocusNotRunning;
  return t.windowsFocusFailed;
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage blocked: the choice simply is not remembered.
  }
}

export function readWindowsMode(): WindowsMode {
  return readStorage(WINDOWS_MODE_KEY) === "list" ? "list" : "dots";
}

export function writeWindowsMode(mode: WindowsMode): void {
  writeStorage(WINDOWS_MODE_KEY, mode);
}

export function readWindowsSort(): WindowsSort {
  return readStorage(WINDOWS_SORT_KEY) === "project" ? "project" : "state";
}

export function writeWindowsSort(sort: WindowsSort): void {
  writeStorage(WINDOWS_SORT_KEY, sort);
}

export type WindowGroup = { project: string | null; windows: ClaudeWindow[] };

/**
 * Windows grouped by project, groups in 线表.json order (`projectRank`); windows that match no
 * project go last as one group with `project: null`. Inside a group the normal `sortWindows` order.
 */
export function groupByProject(windows: ClaudeWindow[]): WindowGroup[] {
  const groups = new Map<string | null, { rank: number; windows: ClaudeWindow[] }>();
  for (const item of windows) {
    const key = item.project ?? null;
    const entry = groups.get(key) ?? { rank: key === null ? Number.POSITIVE_INFINITY : item.projectRank ?? Number.MAX_SAFE_INTEGER, windows: [] };
    entry.windows.push(item);
    groups.set(key, entry);
  }
  return [...groups.entries()]
    .sort((a, b) => a[1].rank - b[1].rank || (a[0] ?? "").localeCompare(b[0] ?? "", "zh-CN"))
    .map(([project, entry]) => ({ project, windows: sortWindows(entry.windows) }));
}

/* ---- Orb size ---- */

export const ORB_SIZES: OrbSize[] = ["small", "medium", "large"];
const ORB_SCALE: Record<OrbSize, number> = { small: 0.8, medium: 1, large: 1.25 };
/** The orb's own box at medium size (80px orb + 10px margin all round). */
export const ORB_BASE_BOX = 100;

export function orbScale(size: OrbSize): number {
  return ORB_SCALE[size];
}

/** Side of the square the orb (with its margin) occupies at this size. */
export function orbBoxSize(size: OrbSize): number {
  return Math.round(ORB_BASE_BOX * ORB_SCALE[size]);
}

export function readOrbSize(): OrbSize {
  const value = readStorage(ORB_SIZE_KEY);
  return value === "small" || value === "large" ? value : "medium";
}

export function writeOrbSize(size: OrbSize): void {
  writeStorage(ORB_SIZE_KEY, size);
}

/* ---- Strip geometry ----
 * Every line in the strip has a fixed height (see `.cw-strip` in styles.css) so the native window
 * can be sized before render — change one, change the other. */

export const STRIP_DEFAULT_WIDTH = 124;
export const STRIP_MIN = { width: 96, height: 48 };
export const STRIP_MAX = { width: 520, height: 720 };
/** Strip's left edge inside the window (it grows to the right, the orb never moves). */
export const STRIP_LEFT = 2;
const STRIP_RIGHT_ROOM = 4;
const STRIP_CHROME_Y = 2 + 5 + 4; // borders + top/bottom padding
const STRIP_CHROME_X = 2 + 12; // borders + left/right padding
const DOT_SIZE = 10;
const DOT_GAP = 5;
const FOOTER_HEIGHT = 12;
const FOOTER_GAP = 4;
const MACHINE_LINE = 3 + 12;
const LIST_ROW_HEIGHT = 15;
/** The strip tucks this far up into the orb box's bottom margin. */
export const STRIP_OVERLAP = 6;
const STRIP_BOTTOM_ROOM = 6;

export function clampStripSize(size: { width: number; height: number }): { width: number; height: number } {
  return {
    width: Math.round(Math.min(STRIP_MAX.width, Math.max(STRIP_MIN.width, size.width))),
    height: Math.round(Math.min(STRIP_MAX.height, Math.max(STRIP_MIN.height, size.height))),
  };
}

export function readStripSize(): StripSize {
  try {
    const value = JSON.parse(readStorage(STRIP_SIZE_KEY) ?? "null") as unknown;
    if (value && typeof value === "object" && "width" in value && "height" in value) {
      const { width, height } = value as { width: unknown; height: unknown };
      if (typeof width === "number" && typeof height === "number" && Number.isFinite(width) && Number.isFinite(height)) {
        return clampStripSize({ width, height });
      }
    }
  } catch {
    // Corrupt value: fall back to automatic.
  }
  return null;
}

export function writeStripSize(size: StripSize): void {
  writeStorage(STRIP_SIZE_KEY, size ? JSON.stringify(size) : null);
}

export function dotsPerRow(stripWidth: number): number {
  return Math.max(1, Math.floor((stripWidth - STRIP_CHROME_X + DOT_GAP) / (DOT_SIZE + DOT_GAP)));
}

/** How many list rows show: every non-idle window, one idle summary row, and idle rows if open. */
export function listRowCount(windows: ClaudeWindow[], idleOpen: boolean): number {
  const idle = windows.filter((item) => item.state === "idle").length;
  return windows.length - idle + (idle > 0 ? 1 : 0) + (idle > 0 && idleOpen ? idle : 0);
}

export type StripLayout = { width: number; height: number; scrolls: boolean };

/**
 * The strip's box. Automatic: default width, height fitting every line. User-sized: exactly what
 * was dragged, with the dots/rows area scrolling when it does not fit. No windows → no strip.
 */
export function stripLayout(windows: ClaudeWindow[], mode: WindowsMode, idleOpen: boolean, machineLine: boolean, size: StripSize): StripLayout | null {
  if (windows.length === 0) return null;
  const width = size?.width ?? STRIP_DEFAULT_WIDTH;
  const rows = Math.ceil(windows.length / dotsPerRow(width));
  const content = mode === "dots" ? rows * DOT_SIZE + (rows - 1) * DOT_GAP : listRowCount(windows, idleOpen) * LIST_ROW_HEIGHT;
  const natural = STRIP_CHROME_Y + content + (machineLine ? MACHINE_LINE : 0) + FOOTER_GAP + FOOTER_HEIGHT;
  if (!size) return { width, height: natural, scrolls: false };
  return { width, height: size.height, scrolls: natural > size.height };
}

/** The collapsed window: the orb box, plus the strip below it when there is one. */
export function compactWindowSize(orbBox: number, strip: StripLayout | null): { width: number; height: number } {
  if (!strip) return { width: orbBox, height: orbBox };
  return {
    width: Math.max(orbBox, STRIP_LEFT + strip.width + STRIP_RIGHT_ROOM),
    height: orbBox - STRIP_OVERLAP + strip.height + STRIP_BOTTOM_ROOM,
  };
}
