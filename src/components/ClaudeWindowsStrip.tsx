import { useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { copy } from "../lib/i18n";
import { bgSilentSince, clampStripSize, isBeforeIdle, formatWaitMinutes, isCodexWindow, machineJobsText, shortStateText, showsMinutes, sortWindows, windowKind, windowLabel, windowsSummary, type StripLayout, type StripSize, type WindowsMode } from "../lib/windows";
import type { ClaudeWindow, Language, MachineJobs } from "../types";

interface Props {
  windows: ClaudeWindow[];
  machine: MachineJobs | null;
  nowSeconds: number;
  language: Language;
  mode: WindowsMode;
  onModeChange: (mode: WindowsMode) => void;
  idleOpen: boolean;
  onIdleOpenChange: (open: boolean) => void;
  /** Box computed by `stripLayout` — the window was sized from the same numbers. */
  layout: StripLayout;
  /** Live resize from the corner handle; `null` = back to automatic. `commit` on release. */
  onResize: (size: StripSize, commit: boolean) => void;
  /** Bring this terminal's tab to the front. */
  onActivate: (tty: string) => void;
  /** Moves the whole floating window when the strip's background is dragged. */
  onDrag: () => void | Promise<void>;
  /** Temporary caption, e.g. a failed tab switch; overrides the summary. */
  message?: string | null;
  /** Playground only: pretend this tty's dot is hovered. */
  initialHovered?: string | null;
}

function ListIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <circle cx="1.6" cy="2" r="1" /><rect x="3.4" y="1.3" width="5.6" height="1.4" rx="0.7" />
      <circle cx="1.6" cy="5" r="1" /><rect x="3.4" y="4.3" width="5.6" height="1.4" rx="0.7" />
      <circle cx="1.6" cy="8" r="1" /><rect x="3.4" y="7.3" width="5.6" height="1.4" rx="0.7" />
    </svg>
  );
}

function DotsIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      {[2, 5, 8].flatMap((cy) => [2, 5, 8].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.15" />))}
    </svg>
  );
}

/**
 * A small strip under the collapsed orb: one entry per live Claude Code terminal, most urgent
 * first. Mode "dots" is one coloured dot per window (a tiny number = background jobs) with the
 * hovered one spelled out in the caption; mode "list" is one row per window with idle ones folded
 * into a single row. Clicking an entry brings that Terminal tab forward. The bottom-right handle
 * resizes the strip freely; content scrolls when it does not fit.
 */
export function ClaudeWindowsStrip({ windows, machine, nowSeconds, language, mode, onModeChange, idleOpen, onIdleOpenChange, layout, onResize, onActivate, onDrag, message = null, initialHovered = null }: Props) {
  const t = copy[language];
  const [hovered, setHovered] = useState<string | null>(initialHovered);
  const sorted = useMemo(() => sortWindows(windows), [windows]);
  const before = sorted.filter((item) => item.state !== "idle" && isBeforeIdle(item));
  const after = sorted.filter((item) => item.state !== "idle" && !isBeforeIdle(item));
  const idle = sorted.filter((item) => item.state === "idle");
  const hoveredWindow = hovered ? sorted.find((item) => item.tty === hovered) ?? null : null;
  const machineLine = machineJobsText(machine, language);

  // Background drag moves the window, like the orb; a press that does not travel stays a click.
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const dragging = useRef(false);
  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    pointerStart.current = { x: event.screenX, y: event.screenY };
    dragging.current = false;
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!pointerStart.current || dragging.current || (event.buttons & 1) === 0) return;
    if (Math.hypot(event.screenX - pointerStart.current.x, event.screenY - pointerStart.current.y) < 5) return;
    dragging.current = true;
    void onDrag();
  };
  const resetPointer = () => { pointerStart.current = null; };
  const activate = (tty: string) => { if (!dragging.current) onActivate(tty); };

  // Corner handle: free width + height, measured from where the press started.
  const resizeStart = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const lastSize = useRef<StripSize>(null);
  const onHandleDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    resizeStart.current = { x: event.screenX, y: event.screenY, width: layout.width, height: layout.height };
  };
  const onHandleMove = (event: ReactPointerEvent<HTMLElement>) => {
    const start = resizeStart.current;
    if (!start) return;
    event.stopPropagation();
    const next = clampStripSize({ width: start.width + event.screenX - start.x, height: start.height + event.screenY - start.y });
    lastSize.current = next;
    onResize(next, false);
  };
  const onHandleUp = (event: ReactPointerEvent<HTMLElement>) => {
    if (!resizeStart.current) return;
    event.stopPropagation();
    resizeStart.current = null;
    if (lastSize.current) onResize(lastSize.current, true);
    lastSize.current = null;
  };

  if (sorted.length === 0) return null;

  const caption = message
    ?? (mode === "dots"
      ? (hoveredWindow ? windowLabel(hoveredWindow, nowSeconds, language) : windowsSummary(sorted, language))
      : t.windowsCount(sorted.length));

  const row = (item: ClaudeWindow) => {
    const kind = windowKind(item);
    const minutes = showsMinutes(item.state) ? formatWaitMinutes(bgSilentSince(item), nowSeconds, language) : null;
    const label = windowLabel(item, nowSeconds, language);
    return (
      <button type="button" key={item.tty} className={`cw-row cw-row--${kind}`} aria-label={label} title={label} onClick={() => activate(item.tty)}>
        <i className={`cw-dot-mark cw-dot-mark--${kind}`} aria-hidden="true" />
        {isCodexWindow(item) ? <span className="cw-agent">Codex</span> : null}
        <span className="cw-row-name">{item.name}</span>
        <span className="cw-row-state">{shortStateText(item, language)}{minutes ? <b>{minutes}</b> : null}</span>
        {item.background > 0 ? <span className="cw-bg-pill">{t.windowsBackground(item.background)}</span> : null}
      </button>
    );
  };

  return (
    <section
      className={`cw-strip cw-strip--${mode}${layout.scrolls ? " cw-strip--scrolls" : ""}`}
      style={{ width: `${layout.width}px`, height: `${layout.height}px` } as CSSProperties}
      aria-label={t.windowsRegion}
      data-hit-region="true"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={resetPointer}
      onPointerCancel={resetPointer}
    >
      <div className="cw-scroll">
        {mode === "dots" ? (
          <div className="cw-dots" onMouseLeave={() => setHovered(null)}>
            {sorted.map((item) => {
              const label = windowLabel(item, nowSeconds, language);
              return (
                <button
                  type="button"
                  key={item.tty}
                  className={`cw-dot cw-dot-mark cw-dot-mark--${windowKind(item)}${isCodexWindow(item) ? " cw-dot--codex" : ""}${hovered === item.tty ? " is-hovered" : ""}`}
                  aria-label={label}
                  title={label}
                  onMouseEnter={() => setHovered(item.tty)}
                  onFocus={() => setHovered(item.tty)}
                  onBlur={() => setHovered(null)}
                  onClick={() => activate(item.tty)}
                >
                  {item.background > 0 ? <span className="cw-dot-count" aria-hidden="true">{item.background > 9 ? "9+" : item.background}</span> : null}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="cw-list">
            {before.map(row)}
            {idle.length > 0 ? (
              <button type="button" className="cw-row cw-row--idle-group" aria-expanded={idleOpen} onClick={() => onIdleOpenChange(!idleOpen)}>
                <i className="cw-dot-mark cw-dot-mark--idle" aria-hidden="true" />
                <span className="cw-row-name">{t.windowsIdleGroup(idle.length)}</span>
                <svg className={`cw-chevron${idleOpen ? " is-open" : ""}`} width="7" height="7" viewBox="0 0 7 7" aria-hidden="true"><path d="M2.3 1.2 4.8 3.5 2.3 5.8" /></svg>
              </button>
            ) : null}
            {idleOpen ? idle.map(row) : null}
            {after.map(row)}
          </div>
        )}
      </div>
      {machineLine ? <div className="cw-machine">{machineLine}</div> : null}
      <div className="cw-footer">
        <span className={`cw-caption${message ? " cw-caption--message" : ""}`} aria-live="polite">{caption}</span>
        <button
          type="button"
          className="cw-toggle"
          aria-label={mode === "dots" ? t.windowsToList : t.windowsToDots}
          title={mode === "dots" ? t.windowsToList : t.windowsToDots}
          onClick={() => onModeChange(mode === "dots" ? "list" : "dots")}
        >
          {mode === "dots" ? <ListIcon /> : <DotsIcon />}
        </button>
      </div>
      <span
        className="cw-resize"
        role="separator"
        aria-label={t.windowsResizeHandle}
        title={t.windowsResizeHandle}
        onPointerDown={onHandleDown}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
        onPointerCancel={onHandleUp}
        onDoubleClick={(event) => { event.stopPropagation(); onResize(null, true); }}
      />
    </section>
  );
}
