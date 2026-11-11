import { useEffect, useState } from "react";
import { fetchCodexSessions } from "../lib/bridge";
import { copy } from "../lib/i18n";
import { formatRunTime, formatWaitMinutes } from "../lib/windows";
import type { CodexSessionsReport, Language } from "../types";
import "./CodexSessions.css";

export const CODEX_SESSIONS_POLL_MS = 5_000;

interface Props {
  active: boolean;
  language: Language;
  preview?: CodexSessionsReport;
  nowSeconds?: number;
}

export function CodexSessions({ active, language, preview, nowSeconds }: Props) {
  const [report, setReport] = useState<CodexSessionsReport | null>(preview ?? null);
  const [failure, setFailure] = useState(false);
  const [open, setOpen] = useState(true);
  const [clock, setClock] = useState(nowSeconds ?? Math.floor(Date.now() / 1000));

  useEffect(() => {
    if (preview || !active) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const next = await fetchCodexSessions();
        if (!cancelled) {
          // An unavailable read does not erase the last usable session list.
          setReport((old) => next.status === "unavailable" && old?.sessions.length ? { ...next, sessions: old.sessions, updatedAt: old.updatedAt } : next);
          setFailure(false);
        }
      } catch {
        if (!cancelled) setFailure(true);
      } finally {
        if (!cancelled) {
          setClock(Math.floor(Date.now() / 1000));
          timer = window.setTimeout(() => void poll(), CODEX_SESSIONS_POLL_MS);
        }
      }
    };
    void poll();
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [active, preview]);

  useEffect(() => {
    if (preview || !active) return;
    const timer = window.setInterval(() => setClock(Math.floor(Date.now() / 1000)), 60_000);
    return () => window.clearInterval(timer);
  }, [active, preview]);

  const shown = preview ?? report;
  const now = preview ? (nowSeconds ?? clock) : clock;
  const stale = failure || shown?.status === "unavailable";
  const partial = shown?.status === "partial";
  const rank = { needsYou: 0, approval: 1, working: 2, unknown: 3, idle: 4 };
  const sessions = [...(shown?.sessions ?? [])].sort((a, b) => rank[a.state] - rank[b.state]);
  const jobs = sessions.reduce((total, session) => total + session.jobs.length, 0);
  const age = shown?.updatedAt == null ? null : formatWaitMinutes(shown.updatedAt, now, language);
  const ageText = age === "刚刚" || age === "now" ? age : age ? `${age}${language === "en" ? " ago" : "前"}` : null;
  const labels = language === "en" ? {
    title: "Codex sessions", note: "By session; switch windows below. Closed windows may remain here.",
    loading: "Loading sessions…", empty: "No sessions found", unavailable: "Sessions unavailable",
    partial: "Some session details unavailable", stale: "Old data", updated: "Data", timeUnknown: "time unknown",
    details: "Instructions and task details unavailable",
    jobKind: { "子代理": "Subagent", "执行中命令": "Running command" },
  } : {
    title: "Codex 会话", note: "按会话显示；切窗用下方窗口列表。已关窗口仍可能留在这里。",
    loading: "正在读取会话…", empty: "暂无会话", unavailable: "暂时读不到会话",
    partial: "部分会话详情暂不可用", stale: "旧数据", updated: "数据", timeUnknown: "时间未知",
    details: "指令与任务详情暂不可用",
    jobKind: { "子代理": "子代理", "执行中命令": "执行中命令" },
  };
  const repeatedNames = new Set(sessions.filter((session, index) => sessions.findIndex((other) => other.name === session.name) !== index).map((session) => session.name));

  return (
    <section className="ep-codex-sessions" aria-label={labels.title}>
      <button type="button" className="ep-codex-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span aria-hidden="true">{open ? "▾" : "▸"}</span><strong>{labels.title}</strong>
        <small>{sessions.length}</small>{jobs > 0 ? <small className="ep-codex-jobs-count">{language === "en" ? `${jobs} running` : `执行中 ${jobs}`}</small> : null}
      </button>
      {open ? <div className="ep-codex-content">
        <p className="ep-codex-note">{labels.note}</p>
        {failure || stale || partial ? <p className="ep-codex-warning" role="status">{failure || stale ? labels.unavailable : labels.partial}{(failure || stale) && sessions.length ? ` · ${labels.stale}` : ""} · {ageText ? `${labels.updated} ${ageText}` : labels.timeUnknown}</p> : null}
        {!shown && !failure ? <p className="ep-codex-empty">{labels.loading}</p> : sessions.length === 0 ? <p className="ep-codex-empty">{failure || stale ? labels.unavailable : labels.empty}</p> : null}
        {sessions.map((session) => {
          const state = copy[language].windowState[session.state];
          const duration = session.state === "working" ? formatRunTime(session.since, now, language) : session.state === "needsYou" || session.state === "approval" ? formatWaitMinutes(session.since, now, language) : null;
          return <article className={`ep-codex-row ep-codex-row--${session.state}`} key={session.id}>
            <div className="ep-codex-line"><i className={`ep-dot ep-dot--${session.state}`} aria-hidden="true" /><strong title={session.cwd}>{session.name}{repeatedNames.has(session.name) ? ` · ${session.id.slice(-6)}` : ""}</strong><span className="ep-codex-state">{state}{duration ? ` · ${duration}` : ""}</span></div>
            {session.detailsAvailable && session.lastPrompt ? <p className="ep-codex-prompt" title={session.lastPrompt}>{session.lastPrompt}</p> : null}
            {session.jobs.length > 0 ? <ul className="ep-codex-jobs">{session.jobs.map((job, index) => <li key={`${job.kind}-${job.name}-${index}`}>{labels.jobKind[job.kind]} · {job.name}</li>)}</ul> : null}
            {!session.detailsAvailable ? <p className="ep-codex-details">{labels.details}</p> : null}
          </article>;
        })}
      </div> : null}
    </section>
  );
}
