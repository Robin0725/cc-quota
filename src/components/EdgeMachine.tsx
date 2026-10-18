import { useState } from "react";
import { CaretDown } from "@phosphor-icons/react";
import { copy } from "../lib/i18n";
import { diskAlert, formatElapsed, formatGigabytes, formatProcessMemory, memoryAlert, unityKindLabel } from "../lib/machine";
import type { Language, MachineStatus } from "../types";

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
export function EdgeMachine({ status, language, initialOpen }: { status: MachineStatus | null; language: Language; initialOpen?: boolean }) {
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
      <button type="button" className="ep-machine-head" aria-expanded={open} onClick={toggle}>
        <strong>{t.machineTitle}</strong>
        <span className={memoryHigh ? "is-alert" : ""} title={memoryHigh ? t.machineMemoryHigh : undefined}>{t.machineMemory} {memory === null ? "—" : `${Math.round(memory)}%`}</span>
        <span className={diskLow ? "is-alert" : ""} title={diskLow ? t.machineDiskLow : undefined}>{t.machineDisk} {status?.disk ? t.machineDiskFree(formatGigabytes(status.disk.freeBytes)) : "—"}</span>
        <span>{unityCount === null ? "Unity —" : `Unity ${unityCount}`}</span>
        <CaretDown size={9} weight="bold" className="ep-machine-caret" aria-hidden="true" />
      </button>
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
    </section>
  );
}
