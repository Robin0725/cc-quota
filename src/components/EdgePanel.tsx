import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { PushPin } from "@phosphor-icons/react";
import { clampEdgeWidth, edgePanelClose, fetchClaudeWindows, focusTerminalTab, getAwayMode, getEdgeSettings, getPreferences, listenEdgePanel, listenEdgePin, setAwayMode, setEdgePinned, setEdgeWidth } from "../lib/bridge";
import { copy, normalizeLanguage } from "../lib/i18n";
import { focusMessage, formatWaitMinutes, isCodexWindow, machineJobsText, showsMinutes, sortWindows, stateText, WINDOWS_POLL_MS } from "../lib/windows";
import type { ClaudeWindowsReport, Language } from "../types";

/** Matches `edge::SHORTCUT_LABEL` in Rust. */
export const EDGE_SHORTCUT = "⌃⌥⌘T";
/** The away marker can also change from the terminal (`外出.sh`); re-read this often while open. */
export const AWAY_POLL_MS = 3_000;

interface Props {
  /** Playground: fixed data, always open, no bridge calls. */
  preview?: { report: ClaudeWindowsReport; language?: Language; nowSeconds: number; message?: string; dark?: boolean; pinned?: boolean; away?: boolean };
}

/**
 * The right sidebar ("dispatch desk"): away-mode switch, then every Claude window with its state,
 * background jobs, what it waits on and the last thing the user asked it. The Rust cursor loop
 * shows, hides, sizes and positions the window (full work-area height); this component slides
 * in/out, keeps its data fresh while open, and owns the pin button and the width drag handle.
 */
export function EdgePanel({ preview }: Props) {
  const [report, setReport] = useState<ClaudeWindowsReport>(preview?.report ?? { windows: [], machine: { unity: 0, codex: 0 } });
  const [open, setOpen] = useState(Boolean(preview));
  const [language, setLanguage] = useState<Language>(preview?.language ?? "zh-CN");
  const [nowSeconds, setNowSeconds] = useState(preview?.nowSeconds ?? Math.floor(Date.now() / 1000));
  const [message, setMessage] = useState<string | null>(preview?.message ?? null);
  const [pinned, setPinned] = useState(preview?.pinned ?? false);
  const [away, setAway] = useState<boolean | null>(preview?.away ?? (preview ? false : null));
  const [awayBusy, setAwayBusy] = useState(false);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number; width: number; frame: number | null } | null>(null);
  const t = copy[language];

  useEffect(() => {
    if (preview) return;
    let cleanup: () => void = () => {};
    let cancelled = false;
    const refreshSettings = () => {
      void getPreferences().then((prefs) => setLanguage(normalizeLanguage(prefs.language))).catch(() => undefined);
      void getEdgeSettings().then((value) => setPinned(value.pinned)).catch(() => undefined);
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
    void listenEdgePin(setPinned).then((off) => { if (cancelled) off(); else cleanupPin = off; }).catch(() => undefined);
    return () => { cancelled = true; cleanup(); cleanupPin(); };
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

  const sorted = useMemo(() => sortWindows(report.windows), [report.windows]);
  const waiting = sorted.filter((item) => item.state === "needsYou").length;
  const machineLine = machineJobsText(report.machine, language);

  const activate = (tty: string) => {
    if (preview) return;
    void focusTerminalTab(tty).then((result) => {
      const text = focusMessage(result, language);
      if (text) setMessage(text);
      else void edgePanelClose();
    });
  };

  const togglePin = () => {
    const next = !pinned;
    setPinned(next);
    if (preview) return;
    void setEdgePinned(next).then((value) => setPinned(value.pinned)).catch(() => setPinned(!next));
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

  // Width: the window is right-anchored, so dragging the left edge left widens it. Screen
  // coordinates stay stable while the window moves under the pointer.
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
    state.width = clampEdgeWidth(state.startWidth + (state.startX - event.screenX));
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

  const pinLabel = pinned ? t.edgeUnpin : t.edgePin;
  return (
    <main className={`edge-panel${open ? " is-open" : ""}${pinned ? " is-pinned" : ""}${resizing ? " is-resizing" : ""}${preview?.dark ? " edge-panel--dark" : ""}`} aria-label={t.windowsRegion}>
      <div className="ep-resize" role="separator" aria-orientation="vertical" aria-label={t.edgeResize} title={t.edgeResize}
        onPointerDown={startResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize} />
      <section className={`ep-away${away ? " is-away" : ""}`} aria-label={t.awayLabel}>
        <div className="ep-away-switch" role="radiogroup" aria-label={t.awayLabel}>
          <button type="button" role="radio" aria-checked={away === false} className={`ep-away-option${away === false ? " is-on" : ""}`} disabled={awayBusy} onClick={() => chooseAway(false)}>{t.awayHome}</button>
          <button type="button" role="radio" aria-checked={away === true} className={`ep-away-option ep-away-option--out${away === true ? " is-on" : ""}`} disabled={awayBusy} onClick={() => chooseAway(true)}>{t.awayOut}</button>
        </div>
        <p className="ep-away-note">{away === null ? " " : away ? t.awayOutNote : t.awayHomeNote}</p>
      </section>
      <header className="ep-header">
        <strong>{t.edgeHeader(sorted.length, waiting)}</strong>
        <span>{pinned ? t.edgeHintPinned : t.edgeHint(EDGE_SHORTCUT)}</span>
        <button type="button" className={`ep-pin${pinned ? " is-on" : ""}`} aria-pressed={pinned} aria-label={pinLabel} title={pinLabel} onClick={togglePin}>
          <PushPin size={14} weight={pinned ? "fill" : "regular"} aria-hidden="true" />
        </button>
      </header>
      {message ? <p className="ep-message" role="status">{message}</p> : null}
      <div className="ep-rows">
        {sorted.length === 0 ? <p className="ep-empty">{t.edgeEmpty}</p> : sorted.map((item) => {
          const minutes = showsMinutes(item.state) ? formatWaitMinutes(item.since, nowSeconds, language) : null;
          return (
            <button type="button" key={item.tty} className={`ep-row ep-row--${item.state}`} onClick={() => activate(item.tty)}>
              <i className={`ep-dot ep-dot--${item.state}`} aria-hidden="true" />
              <span className="ep-main">
                <span className="ep-line">
                  {isCodexWindow(item) ? <span className="ep-agent">Codex</span> : null}
                  <strong>{item.name}</strong>
                  <span className="ep-state">{stateText(item, language)}{minutes ? <b>{minutes}</b> : null}</span>
                  {item.background > 0 ? <span className="ep-pill">{t.windowsBackground(item.background)}</span> : null}
                </span>
                {item.lastPrompt ? <span className="ep-prompt">{item.lastPrompt}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
      {machineLine ? <footer className="ep-footer">{machineLine}</footer> : null}
    </main>
  );
}
