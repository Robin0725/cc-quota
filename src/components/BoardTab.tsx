import { useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowsInSimple, ArrowsOutSimple, CaretDown, CaretLeft, CaretRight, MagnifyingGlass, PaperPlaneTilt } from "@phosphor-icons/react";
import { ACTIVE_STATUSES, STRIP_STATUSES, agoText, boardCounts, cardsByDay, categoryColor, dayKeyOf, filterByStatusAndCategory, filterList, foldedGroups, groupByProject, isDispatchable, projectColor, weekOf, type BoardView } from "../lib/board";
import { fetchBoard, runBoardAction } from "../lib/bridge";
import { copy } from "../lib/i18n";
import type { BoardCard, BoardData, Language } from "../types";
import type { DrawerState } from "./EdgePanel";

export interface BoardNotice { text: string; ok: boolean }

interface Props {
  data: BoardData | null;
  language: Language;
  /** Fresh data after a button ran. */
  onData: (data: BoardData) => void;
  /** The one-line answer of `派.py` (shown by the panel, so it survives a tab switch). */
  onNotice: (notice: BoardNotice) => void;
  /** 「发给指挥台」 went through: the drawer goes back down. */
  onSent: () => void;
  /** The drawer fills the whole panel (otherwise half). */
  full?: boolean;
  onToggleFull?: () => void;
  onClose?: () => void;
  /** Tests / previews: the day the calendar opens on and the clock for 「几分钟前」. */
  today?: Date;
  initialView?: BoardView;
  /** Previews: cards that start ticked. */
  initialPicked?: string[];
}

/** Short names for the category rail (it is only ~50 px wide). */
const CATEGORY_SHORT: Record<string, string> = { 数值平衡: "数值", 美术动效: "美术", 剧情文案: "文案", 工具流程: "工具" };
const shortCategory = (name: string): string => CATEGORY_SHORT[name] ?? name;
const monthDay = (value: string | null | undefined): string => (value && value.length >= 10 ? `${value.slice(5, 7)}/${value.slice(8, 10)}` : "");

const STATUS_KEYS = { 等你: "boardStatusWait", 想法: "boardStatusIdea", 进行中: "boardStatusDoing", 待办: "boardStatusTodo", 已完成: "boardStatusDone" } as const;

/**
 * The task drawer's content: number strip, category rail and three views of `看板.json`
 * (by project, calendar, list). Cards can be ticked and sent to the command desk in one go.
 */
export function BoardTab({ data, language, onData, onNotice, onSent, full, onToggleFull, onClose, today, initialView, initialPicked }: Props) {
  const t = copy[language];
  const now = useMemo(() => today ?? new Date(), [today]);
  const [status, setStatus] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [view, setView] = useState<BoardView>(initialView ?? "project");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set(initialPicked));
  const [busy, setBusy] = useState(false);
  const [closedProjects, setClosedProjects] = useState<ReadonlySet<string>>(new Set());
  const [openFolded, setOpenFolded] = useState<ReadonlySet<string>>(new Set());
  const [day, setDay] = useState<Date>(now);
  const [query, setQuery] = useState("");
  const [listProjects, setListProjects] = useState<ReadonlySet<string>>(new Set());

  const statusLabel = (name: string): string => (name in STATUS_KEYS ? t[STATUS_KEYS[name as keyof typeof STATUS_KEYS]] : name);
  const toggle = <T,>(set: ReadonlySet<T>, value: T): Set<T> => { const next = new Set(set); if (next.has(value)) next.delete(value); else next.add(value); return next; };

  const run = async (action: string, args: string[]) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await runBoardAction(action, args);
      onNotice({ text: result.msg || (result.ok ? "" : t.boardActionFailed), ok: result.ok });
      if (result.ok && action === "给指挥台") { setSelected(new Set()); onSent(); }
      const fresh = await fetchBoard(false);
      if (fresh.data) onData(fresh.data);
    } catch (error) {
      onNotice({ text: `${t.boardActionFailed}：${String(error)}`, ok: false });
    } finally {
      setBusy(false);
    }
  };

  const counts = boardCounts(data);
  const cards = useMemo(() => filterByStatusAndCategory(data?.卡 ?? [], status, category), [data, status, category]);
  const known = useMemo(() => new Set((data?.卡 ?? []).map((card) => card.id)), [data]);
  const pickedIds = [...selected].filter((id) => known.has(id));

  const renderCard = (card: BoardCard, withProject = false) => {
    const dispatchable = isDispatchable(card);
    const sent = card.已派 ? agoText(card.已派.时间, now, language) : null;
    return (
      <li key={card.id} className={`bt-card bt-card--${card.状态}${selected.has(card.id) ? " is-picked" : ""}`} style={{ "--cat": categoryColor(card.类别) } as React.CSSProperties}>
        {dispatchable ? (
          <input type="checkbox" className="bt-check" checked={selected.has(card.id)} aria-label={t.boardSelect(card.标题)} onChange={() => setSelected((value) => toggle(value, card.id))} />
        ) : null}
        <div className="bt-card-main">
          <span className="bt-card-title" title={card.摘要 || card.标题}>{card.标题}</span>
          <span className="bt-card-meta">
            <b className={`bt-status bt-status--${card.状态}`}>{statusLabel(card.状态)}</b>
            <span className="bt-cat">{card.类别}</span>
            {withProject ? <span className="bt-proj"><i style={{ background: projectColor(card.项目) }} aria-hidden="true" />{card.项目}</span> : null}
            {card.已派 ? <span className="bt-sent">{t.boardDispatched(sent ?? "")}</span> : <time>{monthDay(card.完成日 ?? card.日期)}</time>}
          </span>
        </div>
        {!card.已派 && dispatchable ? (
          <button type="button" className="bt-btn bt-btn--send" disabled={busy} title={t.boardDispatch} onClick={() => void run("派出去", ["--卡", card.id])}>
            <PaperPlaneTilt size={11} weight="bold" aria-hidden="true" /><span>{t.boardDispatch}</span>
          </button>
        ) : null}
      </li>
    );
  };

  const filtered = status !== null || category !== null;
  const projectView = () => {
    if (!data) return null;
    const groups = groupByProject(data, cards, filtered);
    const folded = foldedGroups(cards).filter((group) => status === null || group.status === status);
    if (groups.length === 0 && folded.length === 0) return <p className="bt-empty">{t.boardEmpty}</p>;
    return (
      <>
        {groups.map((group) => {
          const closed = closedProjects.has(group.project);
          const total = group.lines.reduce((sum, line) => sum + line.cards.length, 0);
          return (
            <section key={group.project} className="bt-project" aria-label={group.project}>
              <button type="button" className="bt-project-head" aria-expanded={!closed} onClick={() => setClosedProjects((value) => toggle(value, group.project))}>
                <i style={{ background: projectColor(group.project) }} aria-hidden="true" />
                <span>{group.project}</span><small>{t.boardCount(total)}</small>
                {closed ? <CaretRight size={9} weight="bold" aria-hidden="true" /> : <CaretDown size={9} weight="bold" aria-hidden="true" />}
              </button>
              {closed ? null : group.lines.map((line) => {
                const state = line.window ? (line.window.干活 ? "working" : "open") : "closed";
                const text = line.cards.length === 0 ? t.boardLineIdle : state === "working" ? t.boardLineWorking(line.cards.length) : state === "open" ? t.boardLineOpen(line.cards.length) : t.boardLineClosed(line.cards.length);
                return (
                  <div key={line.line} className={`bt-line${line.cards.length === 0 ? " is-idle" : ""}`}>
                    <div className="bt-line-head">
                      <i className={`bt-dot bt-dot--${state}`} aria-hidden="true" />
                      <strong>{line.key === null ? t.boardNoLine : line.line}</strong>
                      <span className="bt-line-state">{text}</span>
                      {line.key === null ? null : line.window ? (
                        <button type="button" className="bt-btn" disabled={busy} onClick={() => void run("切过去", ["--线", line.key!])}>{t.boardSwitchTo}</button>
                      ) : (
                        <button type="button" className="bt-btn bt-btn--go" disabled={busy} onClick={() => void run("开窗办", ["--线", line.key!])}>{t.boardOpenWindow}</button>
                      )}
                    </div>
                    {line.cards.length > 0 ? <ul className="bt-cards">{line.cards.map((card) => renderCard(card))}</ul> : null}
                  </div>
                );
              })}
            </section>
          );
        })}
        {folded.map((group) => {
          const open = openFolded.has(group.status) || status === group.status;
          return (
            <section key={group.status} className="bt-project bt-project--folded" aria-label={statusLabel(group.status)}>
              <button type="button" className="bt-project-head" aria-expanded={open} onClick={() => setOpenFolded((value) => toggle(value, group.status))}>
                <i aria-hidden="true" />
                <span>{statusLabel(group.status)}</span><small>{t.boardCount(group.cards.length)}</small>
                {open ? <CaretDown size={9} weight="bold" aria-hidden="true" /> : <CaretRight size={9} weight="bold" aria-hidden="true" />}
              </button>
              {open ? <ul className="bt-cards">{group.cards.map((card) => renderCard(card, true))}</ul> : null}
            </section>
          );
        })}
      </>
    );
  };

  const calendarView = () => {
    const week = weekOf(day);
    const byDay = cardsByDay(cards);
    const key = dayKeyOf(day);
    const shown = byDay.get(key) ?? [];
    const step = (days: number) => setDay(new Date(day.getFullYear(), day.getMonth(), day.getDate() + days));
    return (
      <div className="bt-calendar">
        <div className="bt-cal-bar">
          <button type="button" className="ep-pin" aria-label={t.boardPrevWeek} title={t.boardPrevWeek} onClick={() => step(-7)}><CaretLeft size={12} weight="bold" aria-hidden="true" /></button>
          <strong>{t.boardMonth(day.getFullYear(), day.getMonth() + 1)}</strong>
          <button type="button" className="bt-btn" onClick={() => setDay(now)}>{t.boardToday}</button>
          <button type="button" className="ep-pin" aria-label={t.boardNextWeek} title={t.boardNextWeek} onClick={() => step(7)}><CaretRight size={12} weight="bold" aria-hidden="true" /></button>
        </div>
        <div className="bt-week" role="group">
          {week.map((date, index) => {
            const dayText = dayKeyOf(date);
            const has = (byDay.get(dayText) ?? []).length > 0;
            return (
              <button key={dayText} type="button" className={`bt-day${dayText === key ? " is-on" : ""}${dayText === dayKeyOf(now) ? " is-today" : ""}`} aria-pressed={dayText === key} onClick={() => setDay(date)}>
                <small>{t.boardWeekdays[index]}</small><b>{date.getDate()}</b><i className={has ? "has" : ""} aria-hidden="true" />
              </button>
            );
          })}
        </div>
        {shown.length === 0 ? <p className="bt-empty">{t.boardDayEmpty}</p> : <ul className="bt-cards">{shown.map((card) => renderCard(card, true))}</ul>}
      </div>
    );
  };

  const listView = () => {
    const rows = filterList(cards, listProjects, query);
    return (
      <div className="bt-list">
        <label className="bt-search">
          <MagnifyingGlass size={12} weight="bold" aria-hidden="true" />
          <input type="search" value={query} placeholder={t.boardSearch} aria-label={t.boardSearch} onChange={(event) => setQuery(event.currentTarget.value)} />
        </label>
        <div className="bt-chips" role="group" aria-label={t.boardAllProjects}>
          {(data?.项目 ?? []).map((project) => (
            <button key={project} type="button" className={`bt-chip${listProjects.has(project) ? " is-on" : ""}`} aria-pressed={listProjects.has(project)} onClick={() => setListProjects((value) => toggle(value, project))}>
              <i style={{ background: projectColor(project) }} aria-hidden="true" />{project}
            </button>
          ))}
        </div>
        {rows.length === 0 ? <p className="bt-empty">{t.boardEmpty}</p> : <ul className="bt-cards">{rows.map((card) => renderCard(card, true))}</ul>}
      </div>
    );
  };

  const unfinished = (data?.卡 ?? []).filter((card) => (ACTIVE_STATUSES as readonly string[]).includes(card.状态)).length;
  const head = (
    <header className="bt-head">
      <div className="bt-head-text">
        <h2>{t.drawerTitle}</h2>
        <p>{t.drawerSub(unfinished)}</p>
      </div>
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
  const viewNames: [BoardView, string][] = [["project", t.boardViewProject], ["calendar", t.boardViewCalendar], ["list", t.boardViewList]];
  // Rail counts: unfinished cards per category under the current status choice.
  const railBase = filterByStatusAndCategory(data.卡, status, null).filter((card) => card.状态 !== "已完成");
  const railCount = (name: string | null) => (name === null ? railBase.length : railBase.filter((card) => card.类别 === name).length);
  return (
    <div className="bt">
      {head}
      <div className={`bt-strip${counts["等你"] > 0 ? " has-wait" : ""}`} role="group" aria-label={t.tabTasks}>
        {STRIP_STATUSES.map((name) => (
          <button key={name} type="button" className={`bt-num bt-num--${name}${status === name ? " is-on" : ""}`} aria-pressed={status === name} onClick={() => setStatus(status === name ? null : name)}>
            <b>{counts[name]}</b><span>{statusLabel(name)}</span>
          </button>
        ))}
      </div>
      <div className="bt-views" role="radiogroup" aria-label={t.boardViews}>
        {viewNames.map(([id, label]) => (
          <button key={id} type="button" role="radio" aria-checked={view === id} className={`bt-view${view === id ? " is-on" : ""}`} onClick={() => setView(id)}>{label}</button>
        ))}
      </div>
      <div className="bt-main">
        <div className="bt-cats" role="group" aria-label={t.boardCategories}>
          <button type="button" className={`bt-cat-tab${category === null ? " is-on" : ""}`} aria-pressed={category === null} onClick={() => setCategory(null)}><b>{t.boardAllCategories}</b><span>{railCount(null)}</span></button>
          {data.类别.map((name) => (
            <button key={name} type="button" className={`bt-cat-tab${category === name ? " is-on" : ""}`} style={{ "--cat": categoryColor(name) } as React.CSSProperties} aria-pressed={category === name} title={name} onClick={() => setCategory(category === name ? null : name)}><b>{shortCategory(name)}</b><span>{railCount(name)}</span></button>
          ))}
        </div>
        <div className="bt-body">{view === "project" ? projectView() : view === "calendar" ? calendarView() : listView()}</div>
      </div>
      {pickedIds.length > 0 ? (
        <div className="bt-bar" role="region" aria-label={t.boardSelected(pickedIds.length)}>
          <span>{t.boardSelected(pickedIds.length)}</span>
          <button type="button" className="bt-btn" disabled={busy} onClick={() => setSelected(new Set())}>{t.boardClearSelection}</button>
          <button type="button" className="bt-send" disabled={busy} onClick={() => void run("给指挥台", pickedIds.flatMap((id) => ["--卡", id]))}>{busy ? t.boardBusy : t.boardSendToCommander}</button>
        </div>
      ) : (
        <p className="bt-foot">{data.漏读.length > 0 ? <span className="bt-missed" title={data.漏读.join("\n")}>{t.boardMissed(data.漏读.length)}</span> : null}{t.drawerFoot}</p>
      )}
    </div>
  );
}

/** Closed drawer: one bar at the bottom of the quota page with the counts; a click opens it. */
export function TaskDock({ data, language, hidden, onOpen }: { data: BoardData | null; language: Language; hidden: boolean; onOpen: () => void }) {
  const t = copy[language];
  const counts = boardCounts(data);
  const wait = counts["等你"] ?? 0;
  return (
    <button type="button" className={`bt-dock${wait > 0 ? " has-wait" : ""}`} aria-hidden={hidden || undefined} tabIndex={hidden ? -1 : undefined} aria-label={t.drawerOpen} onClick={onOpen}>
      <i className="bt-grip" aria-hidden="true" />
      <b className="bt-dock-num">{wait > 0 ? wait : counts["待办"] ?? 0}</b>
      <span className="bt-dock-copy">
        <b>{wait > 0 ? t.dockWait : t.dockTodo}</b>
        <span>{t.dockMeta(counts["进行中"] ?? 0, counts["想法"] ?? 0)}</span>
      </span>
      <span className="bt-dock-go">{t.dockGo}</span>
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

/** Red-dot count for the tab: unfinished cards that wait for the user. */
export const waitingCount = (data: BoardData | null | undefined): number => boardCounts(data)["等你"] ?? 0;
