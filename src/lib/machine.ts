import type { ButlerStatus, Language, MachineStatus, UnityProcess } from "../types";
import { copy } from "./i18n";

/** Above this, memory reads as tight. */
export const MEMORY_ALERT_PERCENT = 85;
/** Below this much free space on the data volume, the disk reads as nearly full. */
export const DISK_ALERT_FREE_BYTES = 30e9;
/** Unity rows listed in the panel before collapsing the rest into "N more". */
export const MAX_UNITY_ROWS = 4;

/**
 * Keep the last good reading per field: a probe that times out once must not blank the panel or
 * make the badge flicker.
 */
export function mergeMachineStatus(previous: MachineStatus | null, next: MachineStatus): MachineStatus {
  return {
    memoryUsedPercent: next.memoryUsedPercent ?? previous?.memoryUsedPercent ?? null,
    disk: next.disk ?? previous?.disk ?? null,
    unity: next.unity ?? previous?.unity ?? null,
  };
}

export function memoryAlert(status: MachineStatus | null): boolean {
  return status?.memoryUsedPercent != null && status.memoryUsedPercent > MEMORY_ALERT_PERCENT;
}

export function diskAlert(status: MachineStatus | null): boolean {
  return status?.disk != null && status.disk.freeBytes < DISK_ALERT_FREE_BYTES;
}

export function machineAlert(status: MachineStatus | null): boolean {
  return memoryAlert(status) || diskAlert(status);
}

/*
 * Danger scale for the orb's two rails. `v` runs 0-100 and is drawn non-linearly so the calm range
 * stays small and the warning range gets most of the rail: 0-70 fills the bottom 40%, 70-100 the
 * top 60% (each 10 points = 20% of the height).
 */
/** Free space at or above this reads as healthy on the data volume. */
export const DISK_HEALTHY_FREE_BYTES = 50e9;
export type DangerTier = "calm" | "yellow" | "orange" | "red";

export function dangerTier(v: number): DangerTier {
  if (v >= 90) return "red";
  if (v >= 80) return "orange";
  if (v >= 70) return "yellow";
  return "calm";
}

/** Where `v` sits on the rail, as a percentage of its height measured from the bottom. */
export function dangerHeightPercent(v: number): number {
  const c = Math.min(100, Math.max(0, v));
  return c <= 70 ? (c / 70) * 40 : 40 + ((c - 70) / 30) * 60;
}

/** Memory: the pressure percentage is already the danger value. */
export function memoryDanger(status: MachineStatus | null): number | null {
  const used = status?.memoryUsedPercent;
  return used == null ? null : Math.min(100, Math.max(0, used));
}

/** Piecewise on FREE space: >=50 GB is calm, then 70->80 at 30 GB, ->90 at 15 GB, ->100 at 5 GB. */
export function diskDangerFromFree(freeBytes: number, totalBytes: number): number {
  const gb = freeBytes / 1e9;
  if (gb <= 5) return 100;
  if (gb <= 15) return 90 + ((15 - gb) / 10) * 10;
  if (gb <= 30) return 80 + ((30 - gb) / 15) * 10;
  if (gb <= 50) return 70 + ((50 - gb) / 20) * 10;
  // Healthy: scale used% against the used% at exactly 50 GB free, staying below the 70 line.
  const usedAtHealthy = 1 - DISK_HEALTHY_FREE_BYTES / totalBytes;
  if (!(totalBytes > 0) || usedAtHealthy <= 0) return 69.9;
  const used = Math.min(1, Math.max(0, 1 - freeBytes / totalBytes));
  return Math.min(69.9, (70 * used) / usedAtHealthy);
}

export function diskDanger(status: MachineStatus | null): number | null {
  return status?.disk ? diskDangerFromFree(status.disk.freeBytes, status.disk.totalBytes) : null;
}

/** Real numbers for the orb's hover/aria text, e.g. "内存 46% · 硬盘剩 61 G". */
export function orbMachineSummary(status: MachineStatus | null, language: Language): string {
  const t = copy[language];
  const parts: string[] = [];
  if (status?.memoryUsedPercent != null) parts.push(t.orbMemory(Math.round(status.memoryUsedPercent)));
  if (status?.disk) {
    const gb = status.disk.freeBytes / 1e9;
    parts.push(t.orbDiskFree(gb >= 10 ? `${Math.round(gb)}` : gb.toFixed(1)));
  }
  return parts.join(" · ");
}

export type OrbBadge = { label: string; alert: boolean; count: number };

/** "U2" while Unity runs; a red "!" when memory or disk is short even with no Unity running. */
export function orbBadge(status: MachineStatus | null): OrbBadge | null {
  const count = status?.unity?.length ?? 0;
  const alert = machineAlert(status);
  if (count > 0) return { label: `U${count}`, alert, count };
  if (alert) return { label: "!", alert, count };
  return null;
}

/** Decimal gigabytes, matching what Finder shows. */
export function formatGigabytes(bytes: number): string {
  const gb = bytes / 1e9;
  return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
}

export function formatProcessMemory(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

export function formatElapsed(seconds: number, language: Language): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (language === "en") {
    if (hours > 0) return `${hours}h ${minutes}m`;
    return minutes > 0 ? `${minutes}m` : `${total}s`;
  }
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return minutes > 0 ? `${minutes} 分` : `${total} 秒`;
}

export function unityKindLabel(item: UnityProcess, language: Language): string {
  const t = copy[language];
  if (item.kind === "build") return t.unityBuild(item.method);
  if (item.kind === "script") return t.unityScript;
  return t.unityEditor;
}

/** The rows the panel lists, plus how many were folded into the "N more" line. */
export function visibleUnityRows(status: MachineStatus | null): { rows: UnityProcess[]; hidden: number } {
  const all = status?.unity ?? [];
  // Builds first, then scripts, then editors; within each, the longest-running first.
  const rank = { build: 0, script: 1, editor: 2 } as const;
  const sorted = [...all].sort((a, b) => rank[a.kind] - rank[b.kind] || b.elapsedSeconds - a.elapsedSeconds);
  return { rows: sorted.slice(0, MAX_UNITY_ROWS), hidden: Math.max(0, sorted.length - MAX_UNITY_ROWS) };
}

/*
 * The "this Mac" card has fixed-height lines (see `.detail-machine` in styles.css), so the window
 * height can be computed before the panel renders. Keep these numbers and the CSS in step.
 */
const MACHINE_CARD_GAP = 8; // margin above the card
const MACHINE_CARD_BASE = 2 + 16 + 12 + 6 + 20 + 7 + 12; // borders, padding, heading, meters, Unity title
const MACHINE_ROWS_OFFSET = 2;
const MACHINE_ROW_HEIGHT = 14;

export function machineSectionHeight(status: MachineStatus | null): number {
  const { rows, hidden } = visibleUnityRows(status);
  const lines = rows.length + (hidden > 0 ? 1 : 0);
  return MACHINE_CARD_GAP + MACHINE_CARD_BASE + (lines > 0 ? MACHINE_ROWS_OFFSET + lines * MACHINE_ROW_HEIGHT : 0);
}

/** Butler readings older than this many hours read as "hasn't run". */
export const BUTLER_STALE_HOURS = 26;
/** A fastest-growing path is only worth a line from this many GB up. */
export const BUTLER_GROWTH_MIN_G = 1;

/** Failed reads keep the last butler reading (the caller passes `undefined` for a failed read). */
export function mergeButlerStatus(previous: ButlerStatus | null, next: ButlerStatus | null | undefined): ButlerStatus | null {
  return next === undefined ? previous : next;
}

export function butlerMode(status: ButlerStatus): "dry" | "clean" | null {
  if (status.mode === "列") return "dry";
  if (status.mode === "删") return "clean";
  return null;
}

/** Whole hours since the last run, or null when the summary carries no time. */
export function butlerAgeHours(status: ButlerStatus, nowSeconds: number): number | null {
  if (status.time == null) return null;
  return Math.max(0, Math.floor((nowSeconds - status.time) / 3600));
}

export function butlerStale(status: ButlerStatus, nowSeconds: number): boolean {
  const hours = butlerAgeHours(status, nowSeconds);
  return hours !== null && (nowSeconds - (status.time ?? 0)) / 3600 > BUTLER_STALE_HOURS;
}

export function formatClock(seconds: number): string {
  const date = new Date(seconds * 1000);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function formatG(value: number): string {
  return value.toFixed(1);
}

/** Last path segment: "~/.codex" -> ".codex". */
export function pathTail(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || path;
}
