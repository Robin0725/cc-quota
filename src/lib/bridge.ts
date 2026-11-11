import { mockBoard } from "./board";
import type { BgJob, BoardActionResult, BoardResult, ButlerStatus, ClaudeWindow, ClaudeWindowsReport, CodexSessionsReport, FocusTabResult, MachineStatus, ManualSub, ProviderDescriptorDto, ProviderId, ProviderSnapshot, QuotaExtras, WidgetPreferences } from "../types";

const defaultPreferences: WidgetPreferences = { locked: false, alwaysOnTop: true, widgetVisible: false, pinnedProvider: null, autoRotateSeconds: 12, language: "zh-CN" };
/** The orb's own square (orb + margin). Mutable: the orb has three sizes; see `setOrbBox`. */
const compactWidgetSize = { width: 100, height: 100 };
const expandedPanelSize = { width: 320, height: 320 };
/** The provider panel's own height; the "this Mac" card adds to it (see `machineSectionHeight`). */
export const BASE_PANEL_HEIGHT = expandedPanelSize.height;
const expandedPanelGap = 10;
const monitorInset = 8;

export type WidgetPlacement = {
  vertical: "below" | "above";
  horizontal: "left" | "right";
};

type LogicalPoint = { x: number; y: number };
type LogicalRect = LogicalPoint & { width: number; height: number };

let expandedWidgetPlacement: WidgetPlacement = { vertical: "below", horizontal: "right" };
let expandRestore: ExpandRestore | null = null;
let currentPanelHeight = BASE_PANEL_HEIGHT;
let widgetIsExpanded = false;
// The collapsed window is the orb's 100 × 100 box plus the Claude windows strip below it; the orb
// keeps its top-left spot, so only the height changes.
let compactSize = { width: compactWidgetSize.width, height: compactWidgetSize.height };
let requestedCompactSize = { ...compactSize };

/**
 * Orb size changed (小/中/大). Only called while collapsed: the expanded layout reads this square
 * when it opens, and the collapse math assumes it did not change in between.
 */
export function setOrbBox(size: number): void {
  compactWidgetSize.width = size;
  compactWidgetSize.height = size;
}
// Expand, collapse and resize all move the same window; running them one at a time keeps a resize
// triggered by fresh machine data from interleaving with a click that collapses the panel.
let windowQueue: Promise<unknown> = Promise.resolve();
function enqueueWindowOp<T>(op: () => Promise<T>): Promise<T> {
  const run = windowQueue.then(op, op);
  windowQueue = run.catch(() => undefined);
  return run;
}

export function calculateExpandedWidgetLayout(compact: LogicalRect, workArea?: LogicalRect, panelHeight = BASE_PANEL_HEIGHT): {
  position: LogicalPoint;
  size: { width: number; height: number };
  placement: WidgetPlacement;
} {
  const size = {
    width: expandedPanelSize.width,
    height: compactWidgetSize.height + expandedPanelGap + panelHeight,
  };
  // The panel opens down and to the right of the orb by default, mirroring left only when the
  // orb sits too close to the right edge for the panel to fit.
  const opensLeftX = compact.x + compact.width - size.width;
  const opensRightX = compact.x;
  let x = opensRightX;
  let y = compact.y;
  const placement: WidgetPlacement = { vertical: "below", horizontal: "right" };

  if (workArea) {
    const minX = workArea.x + monitorInset;
    const maxX = Math.max(minX, workArea.x + workArea.width - size.width - monitorInset);
    const opensLeftFits = opensLeftX >= minX && opensLeftX <= maxX;
    const opensRightFits = opensRightX >= minX && opensRightX <= maxX;
    if (!opensRightFits && opensLeftFits) {
      x = opensLeftX;
      placement.horizontal = "left";
    } else {
      x = Math.min(maxX, Math.max(minX, opensRightX));
    }

    const minY = workArea.y + monitorInset;
    const maxY = Math.max(minY, workArea.y + workArea.height - size.height - monitorInset);
    const fitsBelow = compact.y + size.height <= workArea.y + workArea.height - monitorInset;
    const aboveY = compact.y - panelHeight - expandedPanelGap;
    const fitsAbove = aboveY >= minY;
    if (!fitsBelow && fitsAbove) {
      y = aboveY;
      placement.vertical = "above";
    } else {
      y = Math.min(maxY, Math.max(minY, y));
    }
  }

  return { position: { x, y }, size, placement };
}

export function calculateCompactWidgetAnchor(expanded: LogicalPoint, placement: WidgetPlacement, panelHeight = BASE_PANEL_HEIGHT): LogicalPoint {
  return {
    x: expanded.x + (placement.horizontal === "left" ? expandedPanelSize.width - compactWidgetSize.width : 0),
    y: expanded.y + (placement.vertical === "above" ? panelHeight + expandedPanelGap : 0),
  };
}

export type ExpandRestore = { expandedOrigin: LogicalPoint; compactAnchor: LogicalPoint };

/**
 * Where the orb should land when the panel collapses.
 *
 * The geometric anchor assumes the expanded window still sits exactly where the expand step put
 * it. That holds unless the panel had to be pushed on-screen — a work area too short to fit it —
 * in which case the orb would keep the shifted position instead of returning to the spot the user
 * chose. Restoring the remembered position fixes that, but only while the window has not moved:
 * once it is dragged, the remembered spot is stale and the geometry wins.
 */
export function resolveCompactAnchor(
  expandedPosition: LogicalPoint,
  placement: WidgetPlacement,
  restore: ExpandRestore | null,
  panelHeight = BASE_PANEL_HEIGHT,
): LogicalPoint {
  const unmoved = restore !== null
    && Math.round(restore.expandedOrigin.x) === Math.round(expandedPosition.x)
    && Math.round(restore.expandedOrigin.y) === Math.round(expandedPosition.y);
  return unmoved ? restore.compactAnchor : calculateCompactWidgetAnchor(expandedPosition, placement, panelHeight);
}

/**
 * Browser-only stand-ins for the Rust registry, so the design playground and tests exercise the
 * same table-driven path as the desktop build. Adding a provider here is one row, never a branch.
 */
const mockDescriptors: ProviderDescriptorDto[] = [
  { id: "codex", displayName: "Codex", abbreviation: "CX", accentHex: "#2f6fed" },
  { id: "claude", displayName: "Claude", abbreviation: "CL", accentHex: "#b85a3a" },
  { id: "kimicode", displayName: "Kimi Code", abbreviation: "KM", accentHex: "#7c5cd6" },
];

type MockSnapshotSeed = Pick<ProviderSnapshot, "provider" | "displayName" | "plan" | "resetCredits" | "scopedWindows"> & {
  shortPercent: number;
  shortResetMinutes: number;
  weeklyPercent: number;
  weeklyResetDays: number;
  resetCreditExpiresInDays?: number[];
};

const mockSnapshotSeeds: MockSnapshotSeed[] = [
  { provider: "codex", displayName: "CODEX", plan: "PRO", shortPercent: 74, shortResetMinutes: 78, weeklyPercent: 42, weeklyResetDays: 3.2, resetCredits: 1, resetCreditExpiresInDays: [9] },
  // Claude really does report a per-model bucket in production. The mock carried none, so the
  // tallest card the layout has to survive never appeared during development — which is how a row
  // that clipped exactly this content reached a build.
  { provider: "claude", displayName: "CLAUDE", plan: "MAX", shortPercent: 94, shortResetMinutes: 112, weeklyPercent: 86, weeklyResetDays: 4.5, resetCredits: null, scopedWindows: [{ label: "Fable", remainingPercent: 75, resetsAt: "2026-07-21T03:00:00Z" }] },
  { provider: "kimicode", displayName: "KIMI CODE", plan: "INTERMEDIATE", shortPercent: 99, shortResetMinutes: 240, weeklyPercent: 100, weeklyResetDays: 6.1, resetCredits: null },
];

function mockSnapshot(seed: MockSnapshotSeed): ProviderSnapshot {
  const now = Date.now();
  return {
    provider: seed.provider,
    displayName: seed.displayName,
    plan: seed.plan,
    shortWindow: { remainingPercent: seed.shortPercent, resetsAt: new Date(now + seed.shortResetMinutes * 60_000).toISOString(), windowSeconds: 18_000 },
    weeklyWindow: { remainingPercent: seed.weeklyPercent, resetsAt: new Date(now + seed.weeklyResetDays * 86_400_000).toISOString(), windowSeconds: 604_800 },
    resetCredits: seed.resetCredits,
    scopedWindows: seed.scopedWindows,
    resetCreditExpiresAt: (seed.resetCreditExpiresInDays ?? []).map((days) => new Date(now + days * 86_400_000).toISOString()),
    updatedAt: new Date(now).toISOString(),
    status: "ok",
    message: null,
  };
}

export const mockProviderDescriptors = (): ProviderDescriptorDto[] => mockDescriptors.map((item) => ({ ...item }));
export const mockProviderSnapshots = (): ProviderSnapshot[] => mockSnapshotSeeds.map(mockSnapshot);

export const isTauri = () => "__TAURI_INTERNALS__" in window;

const MINUTE = 60;
/** Designer mock: one build and one background script, memory and disk comfortable. */
export const mockMachineStatus = (): MachineStatus => ({
  memoryUsedPercent: 62,
  disk: { freeBytes: 68e9, totalBytes: 460e9 },
  unity: [
    { pid: 41231, project: "不渡", kind: "build", method: "BuildOpeningSlimMac", elapsedSeconds: 12 * MINUTE, memoryBytes: 3.1e9 },
    { pid: 41876, project: "不渡-忘川", kind: "script", method: "RunChecks", elapsedSeconds: 3 * MINUTE, memoryBytes: 1.4e9 },
  ],
});

/** Designer mock for the warning state: memory tight and disk nearly full. */
export const mockMachineStatusAlert = (): MachineStatus => ({
  ...mockMachineStatus(),
  memoryUsedPercent: 91,
  disk: { freeBytes: 22e9, totalBytes: 460e9 },
});

export async function fetchMachineStatus(): Promise<MachineStatus> {
  if (!isTauri()) return mockMachineStatus();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<MachineStatus>("get_machine_status");
}

/** Disk butler summary, or null when the butler has never written one. */
export async function fetchButlerStatus(): Promise<ButlerStatus | null> {
  if (!isTauri()) return mockButlerStatus();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ButlerStatus | null>("get_butler_status");
}

export async function runButlerNow(): Promise<boolean> {
  if (!isTauri()) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("run_butler_now");
}

export async function openButlerReport(): Promise<boolean> {
  if (!isTauri()) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("open_butler_report");
}

/** Designer mock: a dry run that found 13.3 G cleanable and one project that grew fast. */
export const mockButlerStatus = (): ButlerStatus => ({
  time: Math.floor(Date.now() / 1000) - 35 * 60,
  mode: "列",
  tight: true,
  freeBeforeG: 28,
  freeAfterG: 28,
  cleanableG: 13.3,
  cleanedG: 0,
  alerts: [{ project: "永夜挽歌", path: "~/Documents/cocos-slice-test", growG: 6.2 }],
  topGrowth: [{ path: "~/.codex", sizeG: 36.2, growG: 2.1 }],
  reportPath: "/tmp/butler-report.md",
  running: false,
});

export async function fetchSnapshots(force = false): Promise<ProviderSnapshot[]> {
  if (!isTauri()) return mockProviderSnapshots();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ProviderSnapshot[]>(force ? "refresh_snapshots" : "get_snapshots");
}

/**
 * Registration order is display order — the array comes straight off the Rust registry, so the
 * front end never keeps a provider ordering of its own.
 */
export async function fetchProviderDescriptors(): Promise<ProviderDescriptorDto[]> {
  if (!isTauri()) return mockProviderDescriptors();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ProviderDescriptorDto[]>("get_provider_descriptors");
}

export async function getPreferences(): Promise<WidgetPreferences> {
  if (!isTauri()) return defaultPreferences;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<WidgetPreferences>("get_preferences");
}

export async function updatePreferences(value: WidgetPreferences): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_preferences", { preferences: value });
}

export async function setClickThrough(locked: boolean): Promise<WidgetPreferences> {
  if (!isTauri()) return { ...defaultPreferences, locked };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<WidgetPreferences>("set_widget_locked", { locked });
}

export async function setAlwaysOnTop(alwaysOnTop: boolean): Promise<WidgetPreferences> {
  if (!isTauri()) return { ...defaultPreferences, alwaysOnTop };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<WidgetPreferences>("set_widget_always_on_top", { alwaysOnTop });
}

export async function setWidgetVisible(visible: boolean): Promise<WidgetPreferences> {
  if (!isTauri()) return { ...defaultPreferences, widgetVisible: visible };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<WidgetPreferences>("set_widget_visible", { visible });
}

export async function startDragging(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().startDragging();
}

type WindowGeometry = {
  appWindow: import("@tauri-apps/api/window").Window;
  position: LogicalPoint;
  workArea?: LogicalRect;
  LogicalPosition: typeof import("@tauri-apps/api/window").LogicalPosition;
  LogicalSize: typeof import("@tauri-apps/api/window").LogicalSize;
};

async function readWindowGeometry(): Promise<WindowGeometry> {
  const { currentMonitor, getCurrentWindow, LogicalPosition, LogicalSize } = await import("@tauri-apps/api/window");
  const appWindow = getCurrentWindow();
  const [physicalPosition, monitor] = await Promise.all([
    appWindow.outerPosition(),
    currentMonitor(),
  ]);
  const scaleFactor = monitor?.scaleFactor ?? await appWindow.scaleFactor();
  const position = physicalPosition.toLogical(scaleFactor);
  const workArea = monitor ? (() => {
    const workPosition = monitor.workArea.position.toLogical(scaleFactor);
    const workSize = monitor.workArea.size.toLogical(scaleFactor);
    return { x: workPosition.x, y: workPosition.y, width: workSize.width, height: workSize.height };
  })() : undefined;
  return { appWindow, position: { x: position.x, y: position.y }, workArea, LogicalPosition, LogicalSize };
}

async function applyExpandedLayout(geometry: WindowGeometry, compactAnchor: LogicalPoint, panelHeight: number): Promise<WidgetPlacement> {
  const layout = calculateExpandedWidgetLayout(
    { ...compactAnchor, ...compactWidgetSize },
    geometry.workArea,
    panelHeight,
  );
  expandedWidgetPlacement = layout.placement;
  currentPanelHeight = panelHeight;
  expandRestore = {
    expandedOrigin: { x: Math.round(layout.position.x), y: Math.round(layout.position.y) },
    compactAnchor,
  };
  await geometry.appWindow.setPosition(new geometry.LogicalPosition(expandRestore.expandedOrigin.x, expandRestore.expandedOrigin.y));
  await geometry.appWindow.setSize(new geometry.LogicalSize(layout.size.width, layout.size.height));
  return layout.placement;
}

export function setWidgetExpanded(expanded: boolean, panelHeight = BASE_PANEL_HEIGHT): Promise<WidgetPlacement> {
  return enqueueWindowOp(async () => {
    if (!isTauri()) return { vertical: "below", horizontal: "right" } as WidgetPlacement;
    const geometry = await readWindowGeometry();

    if (expanded) {
      widgetIsExpanded = true;
      return applyExpandedLayout(geometry, geometry.position, panelHeight);
    }

    widgetIsExpanded = false;
    let anchor = resolveCompactAnchor(geometry.position, expandedWidgetPlacement, expandRestore, currentPanelHeight);
    expandRestore = null;
    const workArea = geometry.workArea;
    if (workArea) {
      anchor = {
        x: Math.min(
          workArea.x + workArea.width - compactWidgetSize.width - monitorInset,
          Math.max(workArea.x + monitorInset, anchor.x),
        ),
        y: Math.min(
          workArea.y + workArea.height - compactWidgetSize.height - monitorInset,
          Math.max(workArea.y + monitorInset, anchor.y),
        ),
      };
    }
    compactSize = { ...requestedCompactSize };
    await geometry.appWindow.setSize(new geometry.LogicalSize(compactSize.width, compactSize.height));
    await geometry.appWindow.setPosition(new geometry.LogicalPosition(Math.round(anchor.x), Math.round(anchor.y)));
    expandedWidgetPlacement = { vertical: "below", horizontal: "right" };
    currentPanelHeight = BASE_PANEL_HEIGHT;
    return expandedWidgetPlacement;
  });
}

/**
 * Grow or shrink the open panel when the "this Mac" card changes height. The orb stays where the
 * user put it: the compact anchor is recovered first, then the panel is laid out again around it,
 * so an upward-opening panel moves its top edge rather than pushing the orb down, and a panel that
 * no longer fits below flips above instead of running off screen. Returns `null` when collapsed.
 */
export function resizeExpandedWidget(panelHeight: number): Promise<WidgetPlacement | null> {
  return enqueueWindowOp(async () => {
    if (!isTauri()) return { vertical: "below", horizontal: "right" } as WidgetPlacement;
    if (!widgetIsExpanded) return null;
    if (panelHeight === currentPanelHeight) return expandedWidgetPlacement;
    const geometry = await readWindowGeometry();
    const anchor = resolveCompactAnchor(geometry.position, expandedWidgetPlacement, expandRestore, currentPanelHeight);
    return applyExpandedLayout(geometry, anchor, panelHeight);
  });
}

/**
 * Size the collapsed window for the orb and the Claude windows strip. The top-left corner (and so
 * the orb) stays put. Calls are coalesced: a live strip resize fires this on every pointer move,
 * and only the latest request is applied when the queue gets to it. While expanded the size is
 * just remembered and applied on collapse.
 */
export function resizeCompactWidget(width: number, height: number): Promise<void> {
  requestedCompactSize = { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
  return enqueueWindowOp(async () => {
    const next = requestedCompactSize;
    if (!isTauri() || widgetIsExpanded) return;
    if (next.width === compactSize.width && next.height === compactSize.height) return;
    compactSize = { ...next };
    const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setSize(new LogicalSize(next.width, next.height));
  });
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A mock background job: started `ago` seconds ago, last moved `active` seconds ago (null = unknown). */
type MockJob = { kind: BgJob["kind"]; ago: number; active: number | null; health?: BgJob["health"] };
type MockSeed = Pick<ClaudeWindow, "tty" | "name" | "state"> & Partial<Omit<ClaudeWindow, "since" | "jobs">> & { ago: number | null; jobs?: MockJob[] };
const mockWindowSeeds: MockSeed[] = [
  { tty: "ttys007", name: "总装", state: "needsYou", ago: 3 * 60, background: 2, lastPrompt: "把新做的窗口面板装上，截图给我看" },
  { tty: "ttys003", name: "战斗", state: "needsYou", ago: 11 * 60, lastPrompt: "左上角改成当前页签，照 P5 的样子" },
  { tty: "ttys008", name: "宫殿", state: "approval", ago: 40, background: 1, lastPrompt: "灰盒 V5 第三段跑一遍走查" },
  { tty: "ttys000", name: "夜巡", state: "external", external: "出图", ago: 14 * 60, background: 4, lastPrompt: "第三段地面贴图重画，照 N2 的水彩" },
  { tty: "ttys004", name: "忘川", state: "external", external: "Unity", ago: 6 * 60, background: 2, lastPrompt: "冥河床开场再跑一次主走查" },
  { tty: "ttys005", name: "特效", state: "working", ago: 75 * 60, background: 1, lastPrompt: "1、要更像闭眼。2、要画面同步。3、调用codex CLI，给太阳的四周增加li" },
  { tty: "ttys006", name: "Boss美术", state: "working", ago: 30, lastPrompt: null },
  { tty: "ttys001", name: "角色设定", state: "idle", ago: null },
  { tty: "ttys002", name: "灵龟庄园", state: "idle", ago: 20 * 60, background: 1 },
];

const buildMockWindows = (seeds: MockSeed[], now: number, pidBase: number): ClaudeWindow[] => seeds.map((seed, index) => ({
  tty: seed.tty,
  pid: pidBase + index,
  name: seed.name,
  state: seed.state,
  since: seed.ago === null ? null : now - seed.ago,
  background: seed.background ?? 0,
  external: seed.external ?? null,
  lastPrompt: seed.lastPrompt ?? null,
  ...(seed.project ? { project: seed.project, projectRank: seed.projectRank ?? null } : {}),
  ...(seed.lead ? { lead: true } : {}),
  ...(seed.bgHealth ? { bgHealth: seed.bgHealth } : {}),
  ...(seed.jobs ? { jobs: seed.jobs.map((job) => ({ kind: job.kind, since: now - job.ago, lastActive: job.active === null ? null : now - job.active, health: job.health ?? "ok" })) } : {}),
}));

/** Designer mock: nine windows across every state (the real machine runs about this many). */
export const mockClaudeWindows = (now = nowSeconds()): ClaudeWindow[] => buildMockWindows(mockWindowSeeds, now, 1000);

/** 后台 samples (10-16): healthy with three subagents, healthy image run, silent, lost. */
const mockBackgroundSeeds: MockSeed[] = [
  { tty: "ttys010", name: "僵尸列车 · 总装", state: "external", external: "子代理", ago: 12 * 60, background: 3, bgHealth: "ok", lastPrompt: "把三块贴图并行切好", jobs: [{ kind: "子代理", ago: 12 * 60, active: 20 }, { kind: "子代理", ago: 9 * 60, active: 90 }, { kind: "子代理", ago: 4 * 60, active: 5 }] },
  { tty: "ttys011", name: "永夜 · 玩法", state: "external", external: "出图", ago: 24 * 60, background: 1, bgHealth: "ok", lastPrompt: "出一张新手关卡概念图", jobs: [{ kind: "出图", ago: 24 * 60, active: 2 * 60 }] },
  { tty: "ttys012", name: "九幽 · 美术", state: "external", external: "子代理", ago: 40 * 60, background: 2, bgHealth: "quiet", lastPrompt: "批量切图", jobs: [{ kind: "子代理", ago: 40 * 60, active: 18 * 60, health: "quiet" }, { kind: "命令", ago: 30 * 60, active: 20 }] },
  { tty: "ttys013", name: "永夜 · 特效", state: "external", external: "Codex", ago: 3 * 60, background: 0, bgHealth: "gone", lastPrompt: "让 Codex 审一下 diff", jobs: [] },
];
export const mockBackgroundWindows = (now = nowSeconds()): ClaudeWindow[] => buildMockWindows(mockBackgroundSeeds, now, 2000);

/** Designer-only samples of every tint tier: each busy state at 5 / 20 / 40 min, 1h20 and 2h30. */
const DURATION_SAMPLE_MINUTES = [5, 20, 40, 80, 150];
export const mockDurationWindows = (now = nowSeconds()): ClaudeWindow[] =>
  (["needsYou", "approval", "external", "working"] as const).flatMap((state) =>
    DURATION_SAMPLE_MINUTES.map((minutes, index) => ({
      tty: `sample-${state}-${minutes}`,
      pid: 5000 + index,
      name: `样本·${minutes}分`,
      state,
      since: now - minutes * 60,
      background: 0,
      external: state === "external" ? "出图" : null,
      lastPrompt: null,
    })));

/** By-project sample (10-29): two projects with a 总指挥台 (one of them also has a split window on that line), two without. */
const mockProjectSeeds: MockSeed[] = [
  { tty: "ttys020", name: "射箭", state: "needsYou", ago: 6 * 60, project: "小游戏工厂", projectRank: 5, lastPrompt: "第二关验收截图给我看" },
  { tty: "ttys021", name: "总指挥", state: "working", ago: 4 * 60, project: "小游戏工厂", projectRank: 5, lead: true, background: 1, lastPrompt: "各项目窗口列表里总指挥台置顶" },
  { tty: "ttys022", name: "对标站", state: "external", external: "出图", ago: 12 * 60, project: "小游戏工厂", projectRank: 5, background: 1, lastPrompt: "对标站首页四张图" },
  { tty: "ttys023", name: "总指挥", state: "idle", ago: null, project: "小游戏工厂", projectRank: 5, lastPrompt: "总指挥分窗·上架" },
  { tty: "ttys024", name: "总装", state: "approval", ago: 50, project: "僵尸列车", projectRank: 3, lastPrompt: "打一版 Windows 包" },
  { tty: "ttys025", name: "玩法", state: "working", ago: 22 * 60, project: "僵尸列车", projectRank: 3, lastPrompt: "修车按钮旁写废铁抵扣" },
  { tty: "ttys026", name: "总装", state: "needsYou", ago: 2 * 60, project: "自走棋", projectRank: 4, lastPrompt: "华为继续安装要不要代点" },
  { tty: "ttys027", name: "总指挥", state: "idle", ago: null, project: "自走棋", projectRank: 4, lead: true },
  { tty: "ttys028", name: "工具间", state: "working", ago: 9 * 60, project: "工具间", projectRank: 6, lastPrompt: "总指挥台置顶＋醒目样式" },
];
export const mockProjectWindowsReport = (now = nowSeconds()): ClaudeWindowsReport => ({
  windows: buildMockWindows(mockProjectSeeds, now, 3000),
  machine: { unity: 0, codex: 1 },
});

export const mockClaudeWindowsReport = (now = nowSeconds()): ClaudeWindowsReport => ({
  windows: [...mockClaudeWindows(now), ...mockBackgroundWindows(now)],
  machine: { unity: 1, codex: 2 },
});

export async function fetchClaudeWindows(): Promise<ClaudeWindowsReport> {
  if (!isTauri()) return mockClaudeWindowsReport();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ClaudeWindowsReport>("get_claude_windows");
}

export const mockCodexSessionsReport = (now = Math.floor(Date.now() / 1000)): CodexSessionsReport => ({
  status: "ok",
  updatedAt: now,
  sessions: [
    { id: "preview-codex-1", name: "工具间", cwd: "~/Documents/工具间", state: "working", since: now - 9 * 60, lastPrompt: "补齐会话状态", jobs: [{ kind: "子代理", name: "前端", state: "working" }], detailsAvailable: true },
    { id: "preview-codex-2", name: "总装", cwd: "~/Documents/不渡", state: "needsYou", since: now - 2 * 60, lastPrompt: "验收画面", jobs: [], detailsAvailable: true },
  ],
  message: null,
});

export async function fetchCodexSessions(): Promise<CodexSessionsReport> {
  if (!isTauri()) return mockCodexSessionsReport();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<CodexSessionsReport>("get_codex_sessions");
}

export async function focusTerminalTab(tty: string): Promise<FocusTabResult> {
  if (!isTauri()) return "ok";
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<FocusTabResult>("focus_terminal_tab", { tty });
  } catch {
    return "failed";
  }
}

/** Right-click menu on the orb: three sizes (checked = current) and, when the strip was
 *  resized by hand, a reset. Native menu, so it is not clipped by the small window. */
export async function showOrbMenu(options: {
  current: "small" | "medium" | "large";
  labels: { small: string; medium: string; large: string; resetStrip: string };
  stripResized: boolean;
  onSize: (size: "small" | "medium" | "large") => void;
  onResetStrip: () => void;
}): Promise<void> {
  if (!isTauri()) return;
  const { Menu, CheckMenuItem, MenuItem, PredefinedMenuItem } = await import("@tauri-apps/api/menu");
  const sizes = (["small", "medium", "large"] as const);
  const items = await Promise.all(sizes.map((size) => CheckMenuItem.new({
    id: `orb-size-${size}`,
    text: options.labels[size],
    checked: size === options.current,
    action: () => options.onSize(size),
  })));
  const extra = options.stripResized
    ? [await PredefinedMenuItem.new({ item: "Separator" }), await MenuItem.new({ id: "strip-reset", text: options.labels.resetStrip, action: options.onResetStrip })]
    : [];
  const menu = await Menu.new({ items: [...items, ...extra] });
  await menu.popup();
}

/** Sidebar: pinned (always shown; above every window, or an ordinary window when `windowed`),
 * width in points, which screen side, and text size in percent. */
export type EdgeSettings = { pinned: boolean; windowed: boolean; width: number; left: boolean; font: number };
export const EDGE_MIN_FONT = 80;
export const EDGE_MAX_FONT = 160;
const EDGE_FALLBACK: EdgeSettings = { pinned: false, windowed: false, width: 320, left: false, font: 100 };
export const EDGE_MIN_WIDTH = 220;
export const EDGE_MAX_WIDTH = 520;
export const EDGE_DEFAULT_WIDTH = 320;
export const clampEdgeWidth = (width: number) =>
  Number.isFinite(width) ? Math.min(EDGE_MAX_WIDTH, Math.max(EDGE_MIN_WIDTH, Math.round(width))) : EDGE_DEFAULT_WIDTH;

export async function getEdgeSettings(): Promise<EdgeSettings> {
  if (!isTauri()) return EDGE_FALLBACK;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<EdgeSettings>("get_edge_settings");
}

/** Slide out on hover (`pinned` false), pinned on top, or an ordinary window (`pinned` + `windowed`). */
export async function setEdgeMode(pinned: boolean, windowed: boolean): Promise<EdgeSettings> {
  if (!isTauri()) return { ...EDGE_FALLBACK, pinned, windowed: pinned && windowed };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<EdgeSettings>("set_edge_mode", { pinned, windowed });
}

export async function setEdgeFont(percent: number): Promise<EdgeSettings> {
  if (!isTauri()) return { ...EDGE_FALLBACK, font: percent };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<EdgeSettings>("set_edge_font", { percent });
}

/** The "＋" menu: projects and lines from the away inbox's line list. */
export type LaunchLine = { name: string; paused: boolean; color: string };
export type LaunchProject = { id: string; menu: boolean; lines: LaunchLine[] };

export async function fetchLaunchProjects(): Promise<LaunchProject[]> {
  if (!isTauri()) return [
    { id: "不渡", menu: true, lines: [{ name: "灵龟庄园", paused: false, color: "#E4FFFF" }, { name: "总装", paused: false, color: "" }, { name: "皮影", paused: true, color: "" }] },
    { id: "工具间", menu: true, lines: [{ name: "工具间", paused: false, color: "" }] },
  ];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<LaunchProject[]>("launch_projects");
}

/** Opens a Terminal window in that project line (`line` empty = just chat). */
export async function launchWindow(project: string, line: string, codex: boolean): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("launch_window", { project, line, codex });
}

/** Window mode: a press on the panel brings it above the windows covering it. */
export async function edgeBringFront(): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("edge_bring_front");
}

/** Live while dragging; `persist` on release. */
export async function setEdgeWidth(width: number, persist: boolean): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_edge_width", { width, persist });
}

/** 外出模式 = the away-inbox marker file exists. */
export async function getAwayMode(): Promise<boolean> {
  if (!isTauri()) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("get_away_mode");
}

export async function setAwayMode(away: boolean): Promise<boolean> {
  if (!isTauri()) return away;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("set_away_mode", { away });
}

export async function edgePanelClose(): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("edge_panel_close");
}

/** `edge-show` / `edge-hide` from the Rust cursor loop, for the slide animation. */
export async function listenEdgePanel(handler: (open: boolean) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  const offShow = await listen("edge-show", () => handler(true));
  const offHide = await listen("edge-hide", () => handler(false));
  // A pinned sidebar is shown at launch, possibly before this listener existed: without this the
  // window would sit there transparent (content slid out) and swallow clicks.
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  if (await getCurrentWindow().isVisible().catch(() => false)) handler(true);
  return () => { offShow(); offHide(); };
}

/** `edge-pin` from the tray menu's pin item, so the sidebar's mode buttons follow it. */
export async function listenEdgePin(handler: (settings: EdgeSettings) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen<EdgeSettings>("edge-pin", (event) => handler(event.payload));
}

/** `edge-side`: the panel is about to show on the left (`true`) or right screen edge. */
export async function listenEdgeSide(handler: (left: boolean) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen<boolean>("edge-side", (event) => handler(event.payload));
}

/** A drawn shape in window coordinates; the Rust click-through loop hit-tests against these. */
export type HitRegion = { x: number; y: number; width: number; height: number; radius: number };

export async function setHitRegions(regions: HitRegion[]): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_hit_regions", { regions });
}

/** `true` when the cursor enters a drawn shape, `false` when it leaves for a transparent part. */
export async function listenPointerRegion(handler: (inside: boolean) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen<boolean>("pointer-region", (event) => handler(event.payload));
}

/**
 * Both provider layers from one Rust observation: `activeProvider` includes activity/default
 * fallback for display, while `focusedProvider` is only a direct app/title match. Recovery timers
 * use the latter so leaving and returning to the same assistant resets their bounded attempt set.
 */
export type ProviderFocusState = {
  activeProvider: ProviderId | null;
  focusedProvider: ProviderId | null;
};

export async function getProviderFocusState(): Promise<ProviderFocusState> {
  if (!isTauri()) return { activeProvider: null, focusedProvider: null };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ProviderFocusState>("get_provider_focus_state");
}

export async function listenDesktopEvents(handlers: {
  onPreferences: (value: WidgetPreferences) => void;
  onSnapshots: (value: ProviderSnapshot[]) => void;
}): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  const unlistenPreferences = await listen<WidgetPreferences>("preferences-changed", (event) => handlers.onPreferences(event.payload));
  let unlistenSnapshots: () => void;
  try {
    unlistenSnapshots = await listen<ProviderSnapshot[]>("snapshots-changed", (event) => handlers.onSnapshots(event.payload));
  } catch (error) {
    // Otherwise the first listener leaks: its handle is lost and the caller swallows the rejection.
    unlistenPreferences();
    throw error;
  }
  return () => { unlistenPreferences(); unlistenSnapshots(); };
}

/** Browser stand-in for `get_quota_extras`: two relays, one with an expiry the relay reported. */
export const mockQuotaExtras = (now = Date.now()): QuotaExtras => ({
  relays: [
    { id: "claude-relay", displayName: "Claude 中转", plan: null, balance: { remaining: 35.42, unit: "USD" }, daily: { remaining: 35.42, limit: 300, unit: "USD", resetsAt: new Date(now + 5 * 3_600_000).toISOString() }, isActive: true, expiresAt: new Date(now + 6.3 * 86_400_000).toISOString(), status: "ok", updatedAt: new Date(now).toISOString(), message: null },
    { id: "codex-relay", displayName: "Codex 中转", plan: null, balance: { remaining: 459.32, unit: "USD" }, isActive: true, expiresAt: new Date(now + 2.4 * 86_400_000).toISOString(), status: "ok", updatedAt: new Date(now).toISOString(), message: null },
  ],
  expiry: {
    claude: { expiresAt: new Date(now + 23.4 * 86_400_000).toISOString(), source: "manual" },
    codex: { expiresAt: null, source: null },
    kimicode: { expiresAt: null, source: null },
    "claude-relay": { expiresAt: new Date(now + 6.3 * 86_400_000).toISOString(), source: "auto" },
    "codex-relay": { expiresAt: new Date(now + 2.4 * 86_400_000).toISOString(), source: "auto" },
  },
});

export async function fetchQuotaExtras(): Promise<QuotaExtras> {
  if (!isTauri()) return mockQuotaExtras();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<QuotaExtras>("get_quota_extras");
}

/** `expiresAt` is ISO; `null` clears the manual date. Returns the refreshed extras. */
export async function setSubscriptionExpiry(id: string, expiresAt: string | null): Promise<QuotaExtras> {
  if (!isTauri()) {
    const extras = mockQuotaExtras();
    extras.expiry[id] = expiresAt ? { expiresAt, source: "manual" } : { expiresAt: null, source: null };
    return extras;
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<QuotaExtras>("set_subscription_expiry", { id, expiresAt });
}

const dayString = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const dayOffset = (now: Date, days: number) => dayString(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));

/** Browser stand-in: one about to expire, one renewing monthly, one already past. */
export const mockManualSubs = (now = new Date()): ManualSub[] => [
  { id: "mock-suno", name: "Suno Pro", startDate: dayOffset(now, -27), endDate: dayOffset(now, 2), monthly: false, note: "每月 20 次下载（下载才带商用权）" },
  { id: "mock-jimeng", name: "即梦会员", startDate: dayOffset(now, -45), endDate: null, monthly: true, note: "续费后同时改视频排队.py" },
  { id: "mock-old", name: "Midjourney", startDate: dayOffset(now, -64), endDate: dayOffset(now, -4), monthly: false, note: null },
];

let mockManualStore: ManualSub[] | null = null;

export async function fetchManualSubs(): Promise<ManualSub[]> {
  if (!isTauri()) return (mockManualStore ??= mockManualSubs());
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ManualSub[]>("list_manual_subscriptions");
}

/** Empty `id` adds. Returns the whole refreshed list. */
export async function saveManualSub(item: ManualSub): Promise<ManualSub[]> {
  if (!isTauri()) {
    const list = mockManualStore ??= mockManualSubs();
    mockManualStore = item.id ? list.map((other) => (other.id === item.id ? item : other)) : [...list, { ...item, id: `mock-${list.length}` }];
    return mockManualStore;
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ManualSub[]>("save_manual_subscription", { item });
}

export async function deleteManualSub(id: string): Promise<ManualSub[]> {
  if (!isTauri()) return (mockManualStore = (mockManualStore ?? mockManualSubs()).filter((item) => item.id !== id));
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ManualSub[]>("delete_manual_subscription", { id });
}

/** The sidebar can't take keys; the manual-subscription editor borrows key focus while open. */
export async function setEdgeTyping(on: boolean): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("edge_set_typing", { on });
}

/** The last official round from the cache, never triggering a fetch (sidebar countdowns). */
export async function fetchCachedSnapshots(): Promise<ProviderSnapshot[]> {
  if (!isTauri()) return mockProviderSnapshots();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ProviderSnapshot[]>("get_cached_snapshots");
}

export async function listenSnapshots(handler: (value: ProviderSnapshot[]) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen<ProviderSnapshot[]>("snapshots-changed", (event) => handler(event.payload));
}

export async function listenQuotaExtras(handler: (value: QuotaExtras) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen<QuotaExtras>("quota-extras-changed", (event) => handler(event.payload));
}

/** Task board: re-reads `看板.json`; with `refresh` the collector script runs first. */
export async function fetchBoard(refresh = false): Promise<BoardResult> {
  if (!isTauri()) return { data: mockBoard(), scriptMissing: false, runFailed: false };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<BoardResult>("get_board", { refresh });
}

/** `派.py` buttons (开窗办 / 派出去 / 切过去 / 给指挥台); Rust runs only that whitelist, no shell. */
export async function runBoardAction(action: string, args: string[]): Promise<BoardActionResult> {
  if (!isTauri()) return { ok: true, msg: `（预览）${action}` };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<BoardActionResult>("run_board_action", { action, args });
}
