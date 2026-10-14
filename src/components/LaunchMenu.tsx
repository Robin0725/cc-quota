import { useEffect, useState } from "react";
import { fetchLaunchProjects, launchWindow, type LaunchProject } from "../lib/bridge";
import { copy } from "../lib/i18n";
import type { Language } from "../types";

const LAST_PROJECT = "cc-quota.launch.project";

function readLast(): string | null {
  try { return window.localStorage.getItem(LAST_PROJECT); } catch { return null; }
}
function writeLast(id: string) {
  try { window.localStorage.setItem(LAST_PROJECT, id); } catch { /* per-viewer nicety only */ }
}

/**
 * The sidebar's "＋" (user 10-14), the desktop twin of the phone's 开窗口: pick a project, then a
 * line and Claude or Codex. Paused lines stay listed but dimmed, at the bottom.
 */
export function LaunchMenu({ language, onDone, preview }: { language: Language; onDone: (message: string | null) => void; preview?: LaunchProject[] }) {
  const t = copy[language];
  const [projects, setProjects] = useState<LaunchProject[] | null>(preview ?? null);
  const [current, setCurrent] = useState<string | null>(readLast());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (preview) return;
    let cancelled = false;
    void fetchLaunchProjects().then((value) => { if (!cancelled) setProjects(value); }).catch(() => { if (!cancelled) setProjects([]); });
    return () => { cancelled = true; };
  }, [preview]);

  if (projects === null) return null;
  if (projects.length === 0) return <div className="ep-launch"><p className="ep-launch-empty">{t.launchEmpty}</p></div>;
  const project = projects.find((item) => item.id === current) ?? projects[0];
  const lines = [...project.lines.filter((line) => !line.paused), ...project.lines.filter((line) => line.paused)];

  const open = (line: string, codex: boolean) => {
    if (busy) return;
    const what = `${project.id}·${line}（${codex ? "Codex" : "Claude"}）`;
    if (preview) { onDone(t.launchStarted(what)); return; }
    setBusy(true);
    void launchWindow(project.id, line, codex)
      .then(() => onDone(null))
      .catch((error: unknown) => onDone(String(error)))
      .finally(() => setBusy(false));
  };
  const row = (key: string, label: string, line: string, paused = false, color = "") => (
    <div key={key} className={`ep-launch-row${paused ? " is-paused" : ""}`}>
      <i className="ep-launch-swatch" style={color ? { background: color } : undefined} aria-hidden="true" />
      <span className="ep-launch-name">{label}{paused ? <small>{t.launchPaused}</small> : null}</span>
      <button type="button" disabled={busy} onClick={() => open(line, false)}>Claude</button>
      <button type="button" disabled={busy} onClick={() => open(line, true)}>Codex</button>
    </div>
  );

  return (
    <div className="ep-launch" role="group" aria-label={t.launchOpen}>
      <div className="ep-launch-projects" role="tablist">
        {projects.map((item) => (
          <button type="button" role="tab" key={item.id} aria-selected={item.id === project.id} className={item.id === project.id ? "is-on" : ""}
            onClick={() => { setCurrent(item.id); writeLast(item.id); }}>{item.id}</button>
        ))}
      </div>
      <div className="ep-launch-lines">
        {project.menu && lines.length > 0
          ? lines.map((line) => row(line.name, line.name, line.name, line.paused, line.color))
          : <p className="ep-launch-empty">{t.launchNoLines}</p>}
      </div>
    </div>
  );
}
