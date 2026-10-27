import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowsClockwise, CaretDown, CaretRight, CalendarBlank, Columns, MagnifyingGlass, Rows, X } from "@phosphor-icons/react";
import { BOARD_POLL_MS, DONE_STATUS, cardDay, cardsByDay, categoryColor, dayKey, filterCards, generatedText, groupByStatus, monthGrid, projectColor, sortCards, type BoardSortKey, type BoardView } from "../lib/board";
import { fetchBoard, openBoardFile } from "../lib/bridge";
import { copy } from "../lib/i18n";
import type { BoardCard, BoardData } from "../types";

const t = copy["zh-CN"];
/** Most cards one calendar cell draws before it says 「+N」. */
const CELL_LIMIT = 3;
const LIST_COLUMNS: BoardSortKey[] = ["标题", "项目", "线", "类别", "状态", "来源", "日期", "截止"];

/** `?view=list|calendar` opens straight onto that view (handy for previews); anything else is the status view. */
function initialView(): BoardView {
  const value = new URLSearchParams(window.location.search).get("view");
  return value === "list" || value === "calendar" ? value : "status";
}

interface Props {
  /** Tests / designer: fixed data, no bridge calls. */
  preview?: BoardData;
  /** The day the calendar opens on and highlights; defaults to now. */
  today?: Date;
}

function ProjectDot({ project }: { project: string }) {
  return <i className="bd-dot" style={{ background: projectColor(project) }} aria-hidden="true" />;
}

/**
 * The big task-board window: three views of the cards in `看板.json` (read-only in step one).
 * Data comes from Rust (`get_board`), refreshed when the window opens and every 5 minutes.
 */
export function BoardWindow({ preview, today }: Props) {
  const [data, setData] = useState<BoardData | null>(preview ?? null);
  const [scriptMissing, setScriptMissing] = useState(false);
  const [runFailed, setRunFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<BoardView>(initialView);
  const [projects, setProjects] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: BoardSortKey; ascending: boolean }>({ key: "日期", ascending: false });
  const now = today ?? new Date();
  const [month, setMonth] = useState({ year: now.getFullYear(), month: now.getMonth() });
  const [missedOpen, setMissedOpen] = useState(false);

  const load = useCallback(async (refresh: boolean) => {
    if (refresh) setBusy(true);
    try {
      const result = await fetchBoard(refresh);
      if (result.data) setData(result.data);
      setScriptMissing(result.scriptMissing);
      setRunFailed(result.runFailed);
    } catch {
      // Keep what is on screen.
    } finally {
      if (refresh) setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (preview) return;
    void load(false);
    void load(true);
    const timer = window.setInterval(() => void load(true), BOARD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load, preview]);

  const cards = useMemo(() => filterCards(data?.卡 ?? [], projects, query), [data, projects, query]);
  const statuses = data?.状态 ?? [];
  const chosen = useMemo(() => (data?.卡 ?? []).find((card) => card.id === selected) ?? null, [data, selected]);
  const toggleProject = (project: string) => setProjects((previous) => {
    const next = new Set(previous);
    if (next.has(project)) next.delete(project); else next.add(project);
    return next;
  });
  const isOpen = (key: string, status: string) => open[key] ?? status !== DONE_STATUS;

  const renderCard = (card: BoardCard) => (
    <button type="button" key={card.id} className={`bd-card${selected === card.id ? " is-selected" : ""}`} onClick={() => setSelected(card.id)} title={card.摘要}>
      <span className="bd-card-title">{card.标题}</span>
      <small className="bd-card-sub"><ProjectDot project={card.项目} />{card.项目}·{card.线}</small>
    </button>
  );

  const statusView = (
    <div className="bd-columns">
      {(data?.类别 ?? []).map((category) => {
        const inCategory = cards.filter((card) => card.类别 === category);
        const color = categoryColor(category);
        return (
          <section className="bd-column" key={category} style={{ "--cat": color } as React.CSSProperties} aria-label={category}>
            <header className="bd-column-head"><span className="bd-tag">{category}</span><b>{inCategory.length}</b></header>
            <div className="bd-column-body">
              {groupByStatus(inCategory, statuses).filter((group) => group.cards.length > 0).map((group) => {
                const key = `${category}|${group.status}`;
                const expanded = isOpen(key, group.status);
                return (
                  <div className="bd-group" key={key}>
                    <button type="button" className="bd-group-head" aria-expanded={expanded} onClick={() => setOpen((previous) => ({ ...previous, [key]: !expanded }))}>
                      {expanded ? <CaretDown size={10} weight="bold" aria-hidden="true" /> : <CaretRight size={10} weight="bold" aria-hidden="true" />}
                      <span className={`bd-status bd-status--${group.status}`}>{group.status}</span>
                      <small>{group.cards.length}</small>
                    </button>
                    {expanded ? group.cards.map(renderCard) : null}
                  </div>
                );
              })}
              {inCategory.length === 0 ? <p className="bd-none">{t.boardNoCards}</p> : null}
            </div>
          </section>
        );
      })}
    </div>
  );

  const sorted = useMemo(() => sortCards(cards, sort.key, sort.ascending, statuses), [cards, sort, statuses]);
  const listView = (
    <div className="bd-table-wrap">
      <table className="bd-table">
        <thead>
          <tr>
            {LIST_COLUMNS.map((key) => (
              <th key={key} aria-sort={sort.key === key ? (sort.ascending ? "ascending" : "descending") : "none"}>
                <button type="button" onClick={() => setSort((previous) => ({ key, ascending: previous.key === key ? !previous.ascending : true }))}>
                  {key}{sort.key === key ? (sort.ascending ? " ▲" : " ▼") : ""}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((card) => (
            <tr key={card.id} className={selected === card.id ? "is-selected" : ""} onClick={() => setSelected(card.id)}>
              <td className="bd-cell-title">{card.标题}</td>
              <td><ProjectDot project={card.项目} />{card.项目}</td>
              <td>{card.线}</td>
              <td><span className="bd-tag bd-tag--small" style={{ "--cat": categoryColor(card.类别) } as React.CSSProperties}>{card.类别}</span></td>
              <td><span className={`bd-status bd-status--${card.状态}`}>{card.状态}</span></td>
              <td>{card.来源}</td>
              <td>{card.日期 ?? "—"}</td>
              <td className={card.截止 ? "bd-due" : ""}>{card.截止 ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const byDay = useMemo(() => cardsByDay(cards), [cards]);
  const undated = cards.filter((card) => !cardDay(card)).length;
  const todayKey = dayKey(now.getFullYear(), now.getMonth(), now.getDate());
  const shiftMonth = (delta: number) => setMonth((previous) => {
    const date = new Date(previous.year, previous.month + delta, 1);
    return { year: date.getFullYear(), month: date.getMonth() };
  });
  const calendarView = (
    <div className="bd-calendar">
      <div className="bd-cal-bar">
        <button type="button" onClick={() => shiftMonth(-1)} aria-label={t.boardPrevMonth}>‹</button>
        <strong>{t.boardMonth(month.year, month.month + 1)}</strong>
        <button type="button" onClick={() => shiftMonth(1)} aria-label={t.boardNextMonth}>›</button>
        <button type="button" className="bd-cal-today" onClick={() => setMonth({ year: now.getFullYear(), month: now.getMonth() })}>{t.boardToday}</button>
        {undated > 0 ? <small>{t.boardNoDate(undated)}</small> : null}
      </div>
      <div className="bd-cal-grid bd-cal-weekdays">{t.boardWeekdays.map((name) => <span key={name}>{name}</span>)}</div>
      <div className="bd-cal-weeks">
        {monthGrid(month.year, month.month).map((week) => (
          <div className="bd-cal-grid bd-cal-week" key={week[0].key}>
            {week.map((cell) => {
              const here = byDay.get(cell.key) ?? [];
              return (
                <div className={`bd-cal-cell${cell.inMonth ? "" : " is-outside"}${cell.key === todayKey ? " is-today" : ""}`} key={cell.key} data-day={cell.key}>
                  <b>{cell.day}</b>
                  {here.slice(0, CELL_LIMIT).map((card) => {
                    const kind = cardDay(card)?.kind ?? "date";
                    return <button type="button" key={card.id} className={`bd-chip bd-chip--${kind}`} style={{ "--proj": projectColor(card.项目) } as React.CSSProperties} onClick={() => setSelected(card.id)} title={`${card.项目}·${card.线} ${card.标题}`}>{card.标题}</button>;
                  })}
                  {here.length > CELL_LIMIT ? <span className="bd-more" title={here.slice(CELL_LIMIT).map((card) => card.标题).join("\n")}>{t.boardMore(here.length - CELL_LIMIT)}</span> : null}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );

  const views: { id: BoardView; label: string; icon: React.ReactNode }[] = [
    { id: "calendar", label: t.boardViewCalendar, icon: <CalendarBlank size={14} aria-hidden="true" /> },
    { id: "status", label: t.boardViewStatus, icon: <Columns size={14} aria-hidden="true" /> },
    { id: "list", label: t.boardViewList, icon: <Rows size={14} aria-hidden="true" /> },
  ];
  const note = scriptMissing ? t.boardScriptMissing : runFailed ? t.boardRunFailed : null;

  return (
    <div className="board">
      <header className="bd-top">
        <nav className="bd-views" aria-label={t.boardTitle}>
          {views.map((item) => (
            <button type="button" key={item.id} className={view === item.id ? "is-active" : ""} aria-pressed={view === item.id} onClick={() => setView(item.id)}>{item.icon}{item.label}</button>
          ))}
        </nav>
        <div className="bd-projects" role="group" aria-label={t.boardAllProjects}>
          {(data?.项目 ?? []).map((project) => (
            <button type="button" key={project} className={`bd-pill${projects.has(project) ? " is-on" : ""}`} aria-pressed={projects.has(project)} onClick={() => toggleProject(project)}>
              <ProjectDot project={project} />{project}
            </button>
          ))}
        </div>
        <label className="bd-search">
          <MagnifyingGlass size={13} aria-hidden="true" />
          <input type="search" value={query} placeholder={t.boardSearch} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <div className="bd-meta">
          {note ? <span className="bd-warn">{note}</span> : null}
          <span>{t.boardGenerated(generatedText(data?.生成时间))}</span>
          <button type="button" className="bd-refresh" disabled={busy || Boolean(preview)} onClick={() => void load(true)}>
            <ArrowsClockwise size={13} className={busy ? "bd-spin" : ""} aria-hidden="true" />{busy ? t.boardRefreshing : t.boardRefresh}
          </button>
        </div>
      </header>
      <main className="bd-main">
        {data && data.卡.length === 0 ? <p className="bd-empty">{t.boardEmpty}</p> : view === "status" ? statusView : view === "list" ? listView : calendarView}
        {chosen ? (
          <aside className="bd-drawer" aria-label={chosen.标题}>
            <button type="button" className="bd-drawer-close" onClick={() => setSelected(null)} aria-label={t.boardClose}><X size={14} aria-hidden="true" /></button>
            <h2>{chosen.标题}</h2>
            <dl>
              {([
                [t.boardFieldProject, chosen.项目], [t.boardFieldLine, chosen.线], [t.boardFieldCategory, chosen.类别], [t.boardFieldStatus, chosen.状态],
                [t.boardFieldSource, chosen.来源], [t.boardFieldDate, chosen.日期], [t.boardFieldDue, chosen.截止], [t.boardFieldDone, chosen.完成日],
                [t.boardFieldSummary, chosen.摘要], [t.boardFieldPath, chosen.路径], [t.boardFieldId, chosen.id],
              ] as [string, string | null][]).map(([label, value]) => (
                <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>
              ))}
            </dl>
            {chosen.路径 ? <button type="button" className="bd-open" onClick={() => void openBoardFile(chosen.路径!).catch(() => undefined)}>{t.boardOpenFile}</button> : null}
          </aside>
        ) : null}
      </main>
      {data && data.漏读.length > 0 ? (
        <footer className="bd-foot">
          <button type="button" aria-expanded={missedOpen} onClick={() => setMissedOpen(!missedOpen)}>{t.boardMissed(data.漏读.length)}</button>
          {missedOpen ? <ul>{data.漏读.map((line) => <li key={line}>{line}</li>)}</ul> : null}
        </footer>
      ) : null}
    </div>
  );
}
