import { useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowsClockwise, ArrowsInSimple, ArrowsOutSimple, CaretDown, CaretRight } from "@phosphor-icons/react";
import { agoText, boardSummary, isNotice, isWait, projectRows } from "../lib/board";
import { fetchBoard, runBoardAction } from "../lib/bridge";
import { copy } from "../lib/i18n";
import type { BoardData, Language } from "../types";
import type { DrawerState } from "./EdgePanel";

export interface BoardNotice { text: string; ok: boolean }

interface Props {
  data: BoardData | null;
  language: Language;
  /** Fresh data after a button ran. */
  onData: (data: BoardData) => void;
  /** The one-line answer of `派.py` (shown by the panel, so it survives a tab switch). */
  onNotice: (notice: BoardNotice) => void;
  /** The launch went through: the drawer goes back down. */
  onSent: () => void;
  /** The drawer fills the whole panel (otherwise half). */
  full?: boolean;
  onToggleFull?: () => void;
  onClose?: () => void;
  /** Tests / previews: the clock for 「几分钟前」. */
  today?: Date;
}

type LaunchAgent = "claude" | "codex";
const LAUNCH_AGENT_KEY = "cc-quota.board.launch-agent";
function readLaunchAgent(): LaunchAgent {
  try { return window.localStorage.getItem(LAUNCH_AGENT_KEY) === "codex" ? "codex" : "claude"; } catch { return "claude"; }
}
function writeLaunchAgent(agent: LaunchAgent) {
  try { window.localStorage.setItem(LAUNCH_AGENT_KEY, agent); } catch { /* selection still works for this session */ }
}

const monthDay = (value: string | null | undefined): string => (value && value.length >= 10 ? `${value.slice(5, 7)}/${value.slice(8, 10)}` : "");
const toggled = <T,>(set: ReadonlySet<T>, value: T): Set<T> => { const next = new Set(set); if (next.has(value)) next.delete(value); else next.add(value); return next; };

/**
 * The task drawer's content: one row per project with its 待办 count, a tick box, and one big
 * button that starts a command desk for every ticked project.
 */
export function BoardTab({ data, language, onData, onNotice, onSent, full, onToggleFull, onClose, today }: Props) {
  const t = copy[language];
  const now = useMemo(() => today ?? new Date(), [today]);
  const [ticks, setTicks] = useState<Readonly<Record<string, boolean>>>({});
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [launchAgent, setLaunchAgent] = useState<LaunchAgent>(readLaunchAgent);
  const chooseAgent = (agent: LaunchAgent) => { setLaunchAgent(agent); writeLaunchAgent(agent); };

  const refresh = async () => {
    try {
      const fresh = await fetchBoard(true);
      if (fresh.data) onData(fresh.data);
    } catch (error) {
      onNotice({ text: `${t.boardActionFailed}：${String(error)}`, ok: false });
    }
  };

  const rows = projectRows(data);
  const checked = (row: (typeof rows)[number]): boolean => row.todo.length > 0 && (ticks[row.name] ?? !row.paused);
  const picked = rows.filter((row) => checked(row) && row.fresh.length > 0);
  const handOver = picked.reduce((sum, row) => sum + row.fresh.length, 0);
  const waiting = (data?.卡 ?? []).filter(isWait);
  const WAIT_KEY = "\u0000wait";
  const notices = (data?.卡 ?? []).filter(isNotice);
  const NOTICE_KEY = "\u0000notice";

  const acknowledge = async (path: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await runBoardAction("知道了", [path]);
      if (!result.ok) onNotice({ text: result.msg || t.boardActionFailed, ok: false });
      await refresh();
    } catch (error) {
      onNotice({ text: `${t.boardActionFailed}：${String(error)}`, ok: false });
    } finally {
      setBusy(false);
    }
  };

  const launch = async () => {
    if (busy || handOver === 0) return;
    setBusy(true);
    try {
      const result = await runBoardAction("启动", [...(launchAgent === "codex" ? ["--用", "codex"] : []), "--项目", ...picked.map((row) => row.name)]);
      onNotice({ text: result.msg || (result.ok ? "" : t.boardActionFailed), ok: result.ok });
      if (result.ok) onSent();
      await refresh();
    } catch (error) {
      onNotice({ text: `${t.boardActionFailed}：${String(error)}`, ok: false });
    } finally {
      setBusy(false);
    }
  };

  const ago = data ? agoText(data.生成时间, now, language) : "";
  const head = (
    <header className="bt-head">
      <div className="bt-head-text"><h2>{t.drawerTitle}</h2></div>
      {data ? (
        <button type="button" className="bt-refresh" title={t.boardRefresh} aria-label={t.boardRefresh} onClick={() => void refresh()}>
          {ago || t.boardRefresh}<ArrowsClockwise size={11} weight="bold" aria-hidden="true" />
        </button>
      ) : null}
      {onToggleFull ? (
        <button type="button" className="bt-icon" aria-label={full ? t.drawerShrink : t.drawerExpand} title={full ? t.drawerShrink : t.drawerExpand} onClick={onToggleFull}>
          {full ? <ArrowsInSimple size={13} weight="bold" aria-hidden="true" /> : <ArrowsOutSimple size={13} weight="bold" aria-hidden="true" />}
        </button>
      ) : null}
      {onClose ? (
        <button type="button" className="bt-icon" aria-label={t.drawerClose} title={t.drawerClose} onClick={onClose}><CaretDown size={13} weight="bold" aria-hidden="true" /></button>
      ) : null}
    </header>
  );
  if (!data) return <div className="bt">{head}<p className="bt-empty">{t.boardNoData}</p></div>;

  return (
    <div className="bt">
      {head}
      <div className="bt-body">
        {rows.map((row) => {
          const empty = row.todo.length === 0;
          const expanded = open.has(row.name);
          return (
            <section key={row.name} className={`bt-row${empty ? " is-empty" : ""}${row.paused ? " is-paused" : ""}`} aria-label={row.name}>
              <div className="bt-row-head">
                <input type="checkbox" className="bt-check" checked={checked(row)} disabled={empty} aria-label={t.boardTick(row.name)} onChange={() => setTicks((value) => ({ ...value, [row.name]: !checked(row) }))} />
                <span className="bt-row-name" title={row.name}>{row.name}{row.paused ? t.boardPaused : ""}</span>
                {row.desk ? <em className="bt-tag bt-tag--desk">{t.boardDeskOpen}</em> : null}
                <b className="bt-row-num">{row.todo.length}</b>
                <button type="button" className="bt-caret" aria-expanded={expanded} aria-label={t.boardExpandProject(row.name)} disabled={empty} onClick={() => setOpen((value) => toggled(value, row.name))}>
                  {expanded ? <CaretDown size={11} weight="bold" aria-hidden="true" /> : <CaretRight size={11} weight="bold" aria-hidden="true" />}
                </button>
              </div>
              {expanded ? (
                <ul className="bt-items">
                  {row.todo.map((card) => (
                    <li key={card.id} className="bt-item">
                      <span className="bt-item-title" title={card.标题}>{card.标题}</span>
                      <span className="bt-item-meta">{[card.线 && card.线 !== "—" ? card.线 : "", monthDay(card.日期)].filter(Boolean).join(" · ")}</span>
                      {card.在办 ? <em className="bt-tag bt-tag--doing">{t.boardDoing}</em> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          );
        })}
        {waiting.length > 0 ? (
          <section className="bt-row bt-row--wait" aria-label={t.boardWaitRow(waiting.length)}>
            <div className="bt-row-head">
              <i className="bt-dot" aria-hidden="true" />
              <span className="bt-row-name">{t.boardWaitRow(waiting.length)}</span>
              <small className="bt-wait-hint">{t.boardWaitHint}</small>
              <button type="button" className="bt-caret" aria-expanded={open.has(WAIT_KEY)} aria-label={t.boardExpandProject(t.boardWaitRow(waiting.length))} onClick={() => setOpen((value) => toggled(value, WAIT_KEY))}>
                {open.has(WAIT_KEY) ? <CaretDown size={11} weight="bold" aria-hidden="true" /> : <CaretRight size={11} weight="bold" aria-hidden="true" />}
              </button>
            </div>
            {open.has(WAIT_KEY) ? (
              <ul className="bt-items">
                {waiting.map((card) => (
                  <li key={card.id} className="bt-item">
                    <span className="bt-item-title" title={card.标题}>{card.标题}</span>
                    <span className="bt-item-meta">{[card.项目, monthDay(card.日期)].filter(Boolean).join(" · ")}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}
        {notices.length > 0 ? (
          <section className="bt-row bt-row--notice" aria-label={t.boardNoticeRow(notices.length)}>
            <div className="bt-row-head">
              <span className="bt-row-name">{t.boardNoticeRow(notices.length)}</span>
              <small className="bt-wait-hint">{t.boardNoticeHint}</small>
              <button type="button" className="bt-caret" aria-expanded={open.has(NOTICE_KEY)} aria-label={t.boardExpandProject(t.boardNoticeRow(notices.length))} onClick={() => setOpen((value) => toggled(value, NOTICE_KEY))}>
                {open.has(NOTICE_KEY) ? <CaretDown size={11} weight="bold" aria-hidden="true" /> : <CaretRight size={11} weight="bold" aria-hidden="true" />}
              </button>
            </div>
            {open.has(NOTICE_KEY) ? (
              <ul className="bt-items">
                {notices.map((card) => (
                  <li key={card.id} className="bt-item bt-item--notice">
                    <div className="bt-notice-text">
                      <span className="bt-item-title" title={card.标题}>{card.标题}</span>
                      <span className="bt-item-meta">{[card.项目, card.线 && card.线 !== "—" ? card.线 : "", monthDay(card.日期)].filter(Boolean).join(" · ")}</span>
                    </div>
                    {card.路径 ? <button type="button" className="bt-ack" disabled={busy} onClick={() => void acknowledge(card.路径!)}>{t.boardNoticeAck}</button> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}
      </div>
      <div className="bt-launch-mode" role="group" aria-label={t.boardAgentLabel} title={t.boardAgentHint}>
        <span>{t.boardAgentLabel}</span>
        {(["claude", "codex"] as const).map((agent) => (
          <button key={agent} type="button" aria-pressed={launchAgent === agent} disabled={busy} onClick={() => chooseAgent(agent)}>
            {agent === "codex" ? "Codex" : "Claude"}
          </button>
        ))}
      </div>
      <button type="button" className="bt-launch" disabled={busy || handOver === 0} onClick={() => void launch()}>
        {busy ? t.boardBusy : t.boardLaunch(handOver, picked.length)}
      </button>
      <p className="bt-foot">{data.漏读.length > 0 ? <span className="bt-missed" title={data.漏读.join("\n")}>{t.boardMissed(data.漏读.length)}</span> : null}{t.boardFoot}</p>
    </div>
  );
}

/** Closed drawer: one slim bar at the bottom of the quota page: count on the left, launch button on the right; a click opens the drawer. */
export function TaskDock({ data, language, hidden, onOpen }: { data: BoardData | null; language: Language; hidden: boolean; onOpen: () => void }) {
  const t = copy[language];
  const sum = boardSummary(data);
  return (
    <button type="button" className={`bt-dock${sum.wait > 0 ? " has-wait" : ""}`} aria-hidden={hidden || undefined} tabIndex={hidden ? -1 : undefined} aria-label={t.drawerOpen} onClick={onOpen}>
      <span className="bt-dock-l">
        <b className="bt-dock-num">{sum.todo}</b> {t.boardTodoUnit}
        {sum.wait > 0 ? <> · <em className="bt-dock-wait">{t.dockWait(sum.wait)}</em></> : null} ›
      </span>
      <span className="bt-dock-go">{t.dockLaunch}</span>
    </button>
  );
}

/**
 * The sheet that slides up over the quota page. The handle toggles half/full on a click and
 * follows a drag: up opens further, down closes a step.
 */
export function TaskDrawer({ state, left, onState, children }: { state: DrawerState; left: boolean; onState: (state: DrawerState) => void; children: ReactNode }) {
  const drag = useRef<{ y: number; moved: boolean } | null>(null);
  const finish = (dy: number) => {
    if (dy < -36) onState("full");
    else if (dy > 36) onState(state === "full" ? "half" : "closed");
    else onState(state === "full" ? "half" : "full");
  };
  return (
    <section className={`bt-drawer is-${state}${left ? " is-left" : ""}`} inert={state === "closed"} aria-hidden={state === "closed" || undefined}>
      <div className="bt-grab" role="presentation"
        onPointerDown={(event) => { drag.current = { y: event.clientY, moved: false }; event.currentTarget.setPointerCapture?.(event.pointerId); }}
        onPointerUp={(event) => { const start = drag.current; drag.current = null; if (start) finish(event.clientY - start.y); }}
        onPointerCancel={() => { drag.current = null; }}>
        <i className="bt-grip" aria-hidden="true" />
      </div>
      {children}
    </section>
  );
}

/** Red-dot count: cards that wait for the user. */
export const waitingCount = (data: BoardData | null | undefined): number => boardSummary(data).wait;
