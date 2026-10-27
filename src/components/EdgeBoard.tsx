import { CaretRight } from "@phosphor-icons/react";
import { boardCounts } from "../lib/board";
import { copy } from "../lib/i18n";
import type { BoardData, Language } from "../types";

/** Sidebar row 「任务」: open counts at a glance; click opens the task board window. */
export function EdgeBoard({ data, language, onOpen }: { data: BoardData | null; language: Language; onOpen?: () => void }) {
  const t = copy[language];
  const { waiting, todo, doing } = boardCounts(data);
  return (
    <section className="ep-machine ep-board" aria-label={t.boardRow}>
      <button type="button" className="ep-machine-head" title={t.boardOpen} onClick={onOpen}>
        <strong>{t.boardRow}</strong>
        <span className={waiting > 0 ? "is-alert" : ""}>{data ? t.boardSummary(waiting, todo, doing) : t.boardNoData}</span>
        <CaretRight size={9} weight="bold" className="ep-board-caret" aria-hidden="true" />
      </button>
    </section>
  );
}
