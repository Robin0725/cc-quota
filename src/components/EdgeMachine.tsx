import { useState } from "react";
import { CaretDown } from "@phosphor-icons/react";
import { copy } from "../lib/i18n";
import { BUTLER_GROWTH_MIN_G, butlerAgeHours, butlerMode, butlerStale, diskAlert, formatClock, formatElapsed, formatG, formatProcessMemory, memoryAlert, pathTail, unityKindLabel } from "../lib/machine";
import type { ButlerStatus, Language, MachineStatus } from "../types";

const STORAGE_KEY = "cc-quota.edge.machine-open";

function readOpen(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeOpen(value: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, value ? "1" : "0");
  } catch {
    // Storage blocked: the choice is simply not remembered.
  }
}

/**
 * Sidebar "this Mac" row: memory %, free disk, Unity count; click to list every Unity process.
 * Uses the same status and alert thresholds as the orb's MachineCard.
 */
export function EdgeMachine({ status, language, initialOpen, butler, nowSeconds, background, backgroundTitle, onRunButler, onOpenReport }: {
  status: MachineStatus | null;
  language: Language;
  initialOpen?: boolean;
  butler?: ButlerStatus | null;
  nowSeconds?: number;
  /** Whole-machine background jobs (Unity + Codex); shown in the short line only when above zero. */
  background?: number;
  backgroundTitle?: string;
  onRunButler?: () => void;
  onOpenReport?: () => void;
}) {
  const t = copy[language];
  const [open, setOpen] = useState<boolean>(initialOpen ?? readOpen);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    writeOpen(next);
  };
  const memory = status?.memoryUsedPercent ?? null;
  const memoryHigh = memoryAlert(status);
  const diskLow = diskAlert(status);
  const unityCount = status?.unity?.length ?? null;
  const rows = [...(status?.unity ?? [])].sort((a, b) => b.elapsedSeconds - a.elapsedSeconds);
  return (
    <section className={`ep-machine${open ? " is-open" : ""}`} aria-label={t.machineTitle}>
      <button type="button" className="ep-machine-head" aria-expanded={open} aria-label={t.machineTitle} onClick={toggle}>
        <span className={memoryHigh ? "is-alert" : ""} title={memoryHigh ? t.machineMemoryHigh : undefined}>{t.machineMemory} {memory === null ? "—" : `${Math.round(memory)}%`}</span>
        <span className="ep-machine-dot" aria-hidden="true">·</span>
        <span className={diskLow ? "is-alert" : ""} title={diskLow ? t.machineDiskLow : undefined}>{t.machineDisk} {status?.disk ? `${Math.round(status.disk.freeBytes / 1e9)}G` : "—"}</span>
        {background && background > 0 ? <><span className="ep-machine-dot" aria-hidden="true">·</span><span title={backgroundTitle}>{t.machineBackground} {background}</span></> : null}
        <CaretDown size={9} weight="bold" className="ep-machine-caret" aria-hidden="true" />
      </button>
      {open ? <p className="ep-machine-sum">{unityCount === null ? "Unity —" : `Unity ${unityCount}`}</p> : null}
      {open ? (
        rows.length > 0 ? (
          <ul className="ep-machine-rows">
            {rows.map((item) => (
              <li key={item.pid}>
                <span>{item.project ?? t.unknownProject} · {unityKindLabel(item, language)}</span>
                <b>{formatElapsed(item.elapsedSeconds, language)} · {formatProcessMemory(item.memoryBytes)}</b>
              </li>
            ))}
          </ul>
        ) : <p className="ep-machine-none">{status?.unity == null ? t.machineUnityUnknown : t.machineUnityNone}</p>
      ) : null}
      {open && butler ? <ButlerSection butler={butler} language={language} nowSeconds={nowSeconds ?? Math.floor(Date.now() / 1000)} onRun={onRunButler} onReport={onOpenReport} /> : null}
    </section>
  );
}

/** The disk butler's last result plus two small buttons. Every field of `butler` is optional. */
function ButlerSection({ butler, language, nowSeconds, onRun, onReport }: { butler: ButlerStatus; language: Language; nowSeconds: number; onRun?: () => void; onReport?: () => void }) {
  const t = copy[language];
  const mode = butlerMode(butler);
  const stale = butlerStale(butler, nowSeconds);
  const hours = butlerAgeHours(butler, nowSeconds);
  const head = stale && hours !== null ? t.butlerStale(hours) : t.butlerHead(butler.time != null ? formatClock(butler.time) : "—", mode);
  const amount = mode === "clean"
    ? (butler.cleanedG != null ? t.butlerCleaned(formatG(butler.cleanedG)) : null)
    : (butler.cleanableG != null ? t.butlerCleanable(formatG(butler.cleanableG)) : null);
  const left = butler.freeAfterG != null ? t.butlerFreeAfter(formatG(butler.freeAfterG)) : null;
  const top = butler.topGrowth?.[0];
  const fastest = top?.path && (top.growG ?? 0) >= BUTLER_GROWTH_MIN_G ? t.butlerFastest(pathTail(top.path), formatG(top.growG ?? 0)) : null;
  const names = (butler.alerts ?? []).map((item) => item.project).filter((name): name is string => !!name);
  const alerted = names.length > 0 ? t.butlerAlerted(names.join("、")) : null;
  const running = butler.running === true;
  return (
    <div className="ep-butler">
      <p className={`ep-butler-head${stale ? " is-stale" : ""}`}>{head}</p>
      {amount || left ? <p className="ep-butler-line">{[amount, left].filter(Boolean).join(" · ")}</p> : null}
      {fastest ? <p className="ep-butler-line">{fastest}</p> : null}
      {alerted ? <p className="ep-butler-line">{alerted}</p> : null}
      <div className="ep-butler-actions">
        <button type="button" className="ep-butler-btn" disabled={running} onClick={onRun}>{running ? t.butlerRunning : t.butlerRunNow}</button>
        <button type="button" className="ep-butler-btn" disabled={!butler.reportPath} onClick={onReport}>{t.butlerReport}</button>
      </div>
    </div>
  );
}
