import type { CSSProperties } from "react";
import { copy } from "../lib/i18n";
import {
  diskAlert,
  formatElapsed,
  formatGigabytes,
  formatProcessMemory,
  memoryAlert,
  unityKindLabel,
  visibleUnityRows,
} from "../lib/machine";
import type { Language, MachineStatus } from "../types";

/**
 * Read-only "this Mac" card at the foot of the details panel. Every line has a fixed height in
 * CSS so `machineSectionHeight` can size the window before this renders; there are deliberately
 * no controls here — nothing can stop or signal a process.
 */
export function MachineCard({ status, language }: { status: MachineStatus | null; language: Language }) {
  const t = copy[language];
  const memory = status?.memoryUsedPercent ?? null;
  const disk = status?.disk ?? null;
  const diskUsedPercent = disk && disk.totalBytes > 0 ? Math.min(100, Math.max(0, Math.round(((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100))) : null;
  const memoryHigh = memoryAlert(status);
  const diskLow = diskAlert(status);
  const warning = [memoryHigh ? t.machineMemoryHigh : "", diskLow ? t.machineDiskLow : ""].filter(Boolean).join(" · ");
  const { rows, hidden } = visibleUnityRows(status);
  const unityTitle = status?.unity == null
    ? t.machineUnityUnknown
    : status.unity.length === 0 ? t.machineUnityNone : t.machineUnityCount(status.unity.length);

  return (
    <section className={`detail-machine${warning ? " detail-machine--alert" : ""}`} aria-label={t.machineTitle}>
      <div className="machine-heading">
        <div><i aria-hidden="true" /><strong>{t.machineTitle}</strong></div>
        {warning ? <span className="machine-warning">{warning}</span> : null}
      </div>
      <div className="machine-meters">
        <div className={`machine-meter${memoryHigh ? " machine-meter--alert" : ""}`}>
          <div className="machine-meter-label"><span>{t.machineMemory}</span><b>{memory === null ? "—" : `${memory}%`}</b></div>
          <div className="machine-bar" role="meter" aria-label={t.machineMemory} aria-valuemin={0} aria-valuemax={100} aria-valuenow={memory ?? undefined}>
            <i style={{ width: `${memory ?? 0}%` } as CSSProperties} />
          </div>
        </div>
        <div className={`machine-meter${diskLow ? " machine-meter--alert" : ""}`}>
          <div className="machine-meter-label"><span>{t.machineDisk}</span><b>{disk ? t.machineDiskFree(formatGigabytes(disk.freeBytes)) : "—"}</b></div>
          <div className="machine-bar" role="meter" aria-label={t.machineDisk} aria-valuemin={0} aria-valuemax={100} aria-valuenow={diskUsedPercent ?? undefined}>
            <i style={{ width: `${diskUsedPercent ?? 0}%` } as CSSProperties} />
          </div>
        </div>
      </div>
      <div className="machine-unity-title">{unityTitle}</div>
      {rows.length > 0 || hidden > 0 ? (
        <ul className="machine-unity-rows">
          {rows.map((item) => (
            <li key={item.pid}>
              <span>{item.project ?? t.unknownProject} · {unityKindLabel(item, language)}</span>
              <b>{formatElapsed(item.elapsedSeconds, language)} · {formatProcessMemory(item.memoryBytes)}</b>
            </li>
          ))}
          {hidden > 0 ? <li className="machine-unity-more"><span>{t.machineUnityMore(hidden)}</span></li> : null}
        </ul>
      ) : null}
    </section>
  );
}
