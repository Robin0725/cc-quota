import { useEffect, useState, type ReactNode } from "react";
import { Plus } from "@phosphor-icons/react";
import { setEdgeTyping } from "../lib/bridge";
import { manualRows, parseDay } from "../lib/manual-subs";
import type { Language, ManualSub } from "../types";

const EMPTY: ManualSub = { id: "", name: "", startDate: "", endDate: null, monthly: false, note: null };
const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();
const pad = (value: number) => String(value).padStart(2, "0");
const today = (now: Date) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

/** What the 「订阅」 button on the quota title row says: the most urgent subscription, or just how many there are. */
export function subsSummary(subs: ManualSub[] | null | undefined, now: Date, language: Language): { text: string | null; critical: boolean; count: number } {
  const en = language === "en";
  const rows = manualRows(subs, now, language);
  const first = rows[0];
  if (!first) return { text: null, critical: false, count: 0 };
  const text = first.days === null ? `${first.sub.name} ${first.text}`
    : first.days < 0 ? (en ? `${first.sub.name} ${-first.days}d overdue` : `${first.sub.name} 已过期${-first.days}天`)
    : en ? `${first.sub.name} ${first.days}d` : `${first.sub.name} ${first.days}天`;
  return { text, critical: first.critical, count: rows.length };
}

/**
 * The expanded 「订阅」 list under the quota rows (the toggle lives on the quota title row):
 * `children` are the official / relay rows whose end date can be set, then the hand-typed
 * subscriptions with name + note and how long is left, then the add button.
 */
export function ManualSubsGroup({ subs, now, language, open, onSave, onDelete, openId, children }: {
  subs: ManualSub[];
  now: Date;
  language: Language;
  open: boolean;
  /** Missing in the browser preview: rows still open the editor, saving just closes it. */
  onSave?: (item: ManualSub) => void;
  onDelete?: (id: string) => void;
  /** Preview only: start with this row's editor open (`""` = the add form). */
  openId?: string;
  children?: ReactNode;
}) {
  const en = language === "en";
  const [editing, setEditing] = useState<ManualSub | null>(() => {
    if (openId === undefined) return null;
    return subs.find((item) => item.id === openId) ?? { ...EMPTY, startDate: today(now) };
  });
  const rows = manualRows(subs, now, language);
  return (
    <>
      {open ? (
        <div className="eq-subs is-open" role="group" aria-label={en ? "Subscriptions" : "订阅"}>
          {children}
          {rows.map((row) => (
            <button type="button" className="eq-row eq-row--sub" key={row.sub.id}
              title={en ? "Click to edit" : "点击修改"}
              onPointerDown={stop}
              onClick={(event) => { stop(event); setEditing(row.sub); }}>
              <span className="eq-head">
                <i aria-hidden="true" />
                <strong>{row.sub.name}</strong>
                <span className={`sub-chip sub-chip--compact${row.critical ? " sub-chip--critical" : ""}`}>{row.text}</span>
              </span>
              {row.sub.note ? <span className="eq-line eq-line--note"><span>{row.sub.note}</span></span> : null}
            </button>
          ))}
          <button type="button" className="eq-add" onPointerDown={stop}
            onClick={(event) => { stop(event); setEditing({ ...EMPTY, startDate: today(now) }); }}>
            <Plus size={10} weight="bold" aria-hidden="true" />{en ? "Subscription" : "订阅"}
          </button>
        </div>
      ) : null}
      {editing ? (
        <ManualSubEditor
          initial={editing}
          language={language}
          typing={Boolean(onSave)}
          onSave={(item) => { onSave?.(item); setEditing(null); }}
          onDelete={editing.id ? () => { onDelete?.(editing.id); setEditing(null); } : undefined}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </>
  );
}

/** Same card as the date picker. Real text fields: only the editor asks the sidebar for key focus. */
export function ManualSubEditor({ initial, language = "zh-CN", typing = true, onSave, onDelete, onClose }: {
  initial: ManualSub;
  language?: Language;
  typing?: boolean;
  onSave: (item: ManualSub) => void;
  onDelete?: () => void;
  onClose: () => void;
}) {
  const en = language === "en";
  const [draft, setDraft] = useState<ManualSub>(initial);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!typing) return;
    void setEdgeTyping(true).catch(() => undefined);
    return () => { void setEdgeTyping(false).catch(() => undefined); };
  }, [typing]);
  const patch = (change: Partial<ManualSub>) => { setDraft((current) => ({ ...current, ...change })); setError(null); };
  const submit = () => {
    if (!draft.name.trim()) return setError(en ? "Name is empty" : "名字不能空");
    if (!parseDay(draft.startDate)) return setError(en ? "Pick a start day" : "开始日要填");
    if (!draft.monthly && !parseDay(draft.endDate)) return setError(en ? "Pick an end day or tick monthly" : "要填到期日，或勾按月续");
    onSave({ ...draft, name: draft.name.trim(), note: draft.note?.trim() || null, endDate: draft.monthly ? null : draft.endDate });
  };
  return (
    <div className="sub-picker-backdrop" onPointerDown={stop} onPointerUp={stop} onClick={(event) => { stop(event); onClose(); }}>
      <div className="sub-picker sub-editor" role="dialog" aria-label={en ? "Subscription" : "订阅"} onClick={stop}>
        <header className="sub-picker-head">
          <strong>{initial.id ? (en ? "Edit subscription" : "改订阅") : (en ? "New subscription" : "新订阅")}</strong>
        </header>
        <label className="sub-field"><span>{en ? "Name" : "名字"}</span>
          <input type="text" value={draft.name} maxLength={40} onChange={(event) => patch({ name: event.target.value })} />
        </label>
        <label className="sub-field"><span>{en ? "Start" : "开始日"}</span>
          <input type="date" value={draft.startDate} onChange={(event) => patch({ startDate: event.target.value })} />
        </label>
        <label className="sub-field sub-field--check">
          <input type="checkbox" checked={draft.monthly} onChange={(event) => patch({ monthly: event.target.checked })} />
          <span>{en ? "Renews monthly (same day each month)" : "按月续（每月同日到期）"}</span>
        </label>
        {draft.monthly ? null : (
          <label className="sub-field"><span>{en ? "Ends" : "到期日"}</span>
            <input type="date" value={draft.endDate ?? ""} onChange={(event) => patch({ endDate: event.target.value || null })} />
          </label>
        )}
        <label className="sub-field"><span>{en ? "Note" : "备注"}</span>
          <input type="text" value={draft.note ?? ""} maxLength={120} placeholder={en ? "optional" : "可不填"} onChange={(event) => patch({ note: event.target.value })} />
        </label>
        {error ? <p className="sub-editor-error" role="alert">{error}</p> : null}
        <footer className="sub-picker-foot">
          {onDelete ? <button type="button" className="sub-picker-clear" onClick={onDelete}>{en ? "Delete" : "删除"}</button> : <span />}
          <span className="sub-editor-actions">
            <button type="button" onClick={onClose}>{en ? "Cancel" : "取消"}</button>
            <button type="button" className="sub-editor-save" onClick={submit}>{en ? "Save" : "保存"}</button>
          </span>
        </footer>
      </div>
    </div>
  );
}
