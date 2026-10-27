import type { BoardCard, BoardData, BoardWindowInfo } from "../types";

export type BoardView = "project" | "calendar" | "list";
/** The sidebar re-reads the JSON this often; opening the tab also runs the collector once. */
export const BOARD_POLL_MS = 60_000;
/** Status order of the counter strip and the folded groups. */
export const STRIP_STATUSES = ["等你", "想法", "进行中", "待办"] as const;
export const FOLDED_STATUSES = ["想法", "已完成"] as const;
export const ACTIVE_STATUSES = ["等你", "进行中", "待办"] as const;
/** Cards whose line is unknown (`线` is 「—」 or empty) sit under this name inside their project. */
export const NO_LINE = "未分线";
const STATUS_RANK: Record<string, number> = { 等你: 0, 进行中: 1, 待办: 2, 想法: 3, 已完成: 4 };

const CATEGORY_COLORS: Record<string, string> = {
  "BUG": "#e0705f",
  "数值平衡": "#a78bd6",
  "UI/UX": "#5aa2f0",
  "美术动效": "#e0699c",
  "剧情文案": "#4fc3b0",
  "开发": "#58b878",
  "宣发": "#e0a83a",
  "工具流程": "#8a97a8",
};
const PROJECT_COLORS: Record<string, string> = {
  "不渡": "#e0705f",
  "永夜挽歌": "#a78bd6",
  "僵尸列车": "#7fbf4f",
  "自走棋": "#e0a83a",
  "九幽夜巡": "#5aa2f0",
  "工具间": "#8a97a8",
};
const FALLBACK = "#8a97a8";
export const categoryColor = (name: string): string => CATEGORY_COLORS[name] ?? FALLBACK;
export const projectColor = (name: string): string => PROJECT_COLORS[name] ?? FALLBACK;

export const isDispatchable = (card: BoardCard): boolean => card.可派 !== false;
export const lineName = (card: BoardCard): string => (!card.线 || card.线 === "—" ? NO_LINE : card.线);

/** Count per status for the number strip (and the red dot on the tab: `等你`). */
export function boardCounts(data: BoardData | null | undefined): Record<string, number> {
  const cards = data?.卡 ?? [];
  return Object.fromEntries(STRIP_STATUSES.map((status) => [status, cards.filter((card) => card.状态 === status).length]));
}

/** Strip choice (one status or none) and category tab (one or all), applied together. */
export function filterByStatusAndCategory(cards: BoardCard[], status: string | null, category: string | null): BoardCard[] {
  return cards.filter((card) => (status === null || card.状态 === status) && (category === null || card.类别 === category));
}

export interface LineGroup {
  /** 「项目/线」, the argument 派.py wants; null for 「未分线」 (no window can be opened for it). */
  key: string | null;
  line: string;
  /** The live window of this line, if any. */
  window: BoardWindowInfo | null;
  cards: BoardCard[];
}
export interface ProjectGroup {
  project: string;
  lines: LineGroup[];
}

/**
 * By-project view. A line shows when it has an unfinished card, or when its window is open
 * (an open window with no card is a grey one-liner). With a filter on, only lines with cards stay.
 */
export function groupByProject(data: BoardData, cards: BoardCard[], filtered: boolean): ProjectGroup[] {
  const windows = new Map((data.窗口 ?? []).map((item) => [`${item.项目}/${item.线}`, item]));
  const active = cards.filter((card) => (ACTIVE_STATUSES as readonly string[]).includes(card.状态));
  const projects: string[] = [...data.项目];
  const note = (name: string) => { if (name && !projects.includes(name)) projects.push(name); };
  active.forEach((card) => note(card.项目));
  (data.窗口 ?? []).forEach((item) => note(item.项目));
  const groups: ProjectGroup[] = [];
  for (const project of projects) {
    const lines = new Map<string, LineGroup>();
    const lineOf = (line: string): LineGroup => {
      let found = lines.get(line);
      if (!found) {
        const key = line === NO_LINE ? null : `${project}/${line}`;
        found = { key, line, window: key ? windows.get(key) ?? null : null, cards: [] };
        lines.set(line, found);
      }
      return found;
    };
    for (const card of active) if (card.项目 === project) lineOf(lineName(card)).cards.push(card);
    if (!filtered) for (const item of data.窗口 ?? []) if (item.项目 === project) lineOf(item.线);
    for (const line of lines.values()) line.cards.sort((a, b) => (STATUS_RANK[a.状态] ?? 9) - (STATUS_RANK[b.状态] ?? 9));
    const shown = [...lines.values()].filter((line) => line.cards.length > 0 || line.window !== null);
    // Busy lines first, then lines with only an open window; 未分线 last.
    shown.sort((a, b) => Number(a.key === null) - Number(b.key === null) || b.cards.length - a.cards.length);
    if (shown.length > 0) groups.push({ project, lines: shown });
  }
  return groups;
}

/** The folded groups at the bottom: 想法 and 已完成 (newest first). */
export function foldedGroups(cards: BoardCard[]): { status: string; cards: BoardCard[] }[] {
  return FOLDED_STATUSES.map((status) => ({
    status,
    cards: cards.filter((card) => card.状态 === status).sort((a, b) => (b.完成日 ?? b.日期 ?? "").localeCompare(a.完成日 ?? a.日期 ?? "")),
  })).filter((group) => group.cards.length > 0);
}

/** List view: project chips (empty = all) plus the search box over title, line, project, summary. */
export function filterList(cards: BoardCard[], projects: ReadonlySet<string>, query: string): BoardCard[] {
  const needle = query.trim().toLowerCase();
  return cards
    .filter((card) => {
      if (projects.size > 0 && !projects.has(card.项目)) return false;
      if (!needle) return true;
      return [card.标题, card.线, card.摘要, card.项目].some((field) => (field ?? "").toLowerCase().includes(needle));
    })
    .sort((a, b) => (STATUS_RANK[a.状态] ?? 9) - (STATUS_RANK[b.状态] ?? 9) || (b.日期 ?? "").localeCompare(a.日期 ?? ""));
}

export const pad2 = (value: number): string => String(value).padStart(2, "0");
export const dayKeyOf = (date: Date): string => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

/** The day a card sits on: 截止 first, then 完成日, else 日期. */
export function cardDay(card: BoardCard): string | null {
  return card.截止 || card.完成日 || card.日期 || null;
}

export function cardsByDay(cards: BoardCard[]): Map<string, BoardCard[]> {
  const map = new Map<string, BoardCard[]>();
  for (const card of cards) {
    const day = cardDay(card);
    if (day) map.set(day, [...(map.get(day) ?? []), card]);
  }
  return map;
}

/** The seven days (Monday first) of the week that holds `day`. */
export function weekOf(day: Date): Date[] {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate() - ((day.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, index) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + index));
}

/** 「3 分钟前」-style age of an ISO time; empty when it cannot be read. */
export function agoText(value: string | undefined | null, now: Date, language: "zh-CN" | "en"): string {
  const at = value ? new Date(value).getTime() : Number.NaN;
  if (Number.isNaN(at)) return "";
  const minutes = Math.max(0, Math.round((now.getTime() - at) / 60_000));
  const [count, unit] = minutes < 1 ? [0, "now"] : minutes < 60 ? [minutes, "m"] : minutes < 1440 ? [Math.round(minutes / 60), "h"] : [Math.round(minutes / 1440), "d"];
  if (language === "en") return unit === "now" ? "just now" : `${count}${unit} ago`;
  return unit === "now" ? "刚刚" : `${count} ${unit === "m" ? "分钟" : unit === "h" ? "小时" : "天"}前`;
}

/** Designer / dev mock: cards of every status plus live windows, for the browser preview and tests. */
export function mockBoard(today: Date = new Date()): BoardData {
  const shift = (days: number): string => dayKeyOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() + days));
  const base = { 来源: "转交单", 完成日: null, 截止: null, 路径: "/Users/robin/Documents/工具间/线页.md", 可派: true };
  const card = (n: number, 标题: string, 项目: string, 线: string, 类别: string, 状态: string, extra: Partial<BoardCard> = {}): BoardCard => ({
    id: `mock:${n}`, 标题, 项目, 线, 类别, 状态, 日期: shift(-(n % 6)), 摘要: `${项目}/${线} · ${标题}的一两句说明`, ...base, ...extra,
  });
  return {
    生成时间: today.toISOString(),
    类别: ["BUG", "数值平衡", "UI/UX", "美术动效", "剧情文案", "开发", "宣发", "工具流程"],
    状态: ["等你", "想法", "进行中", "待办", "已完成"],
    项目: ["不渡", "永夜挽歌", "僵尸列车", "自走棋", "九幽夜巡", "工具间"],
    窗口: [
      { 项目: "不渡", 线: "特效", tty: "ttys001", 干活: true },
      { 项目: "不渡", 线: "总装", tty: "ttys002", 干活: false },
      { 项目: "永夜挽歌", 线: "战斗", tty: "ttys003", 干活: true },
      { 项目: "僵尸列车", 线: "玩法", tty: "ttys004", 干活: false },
    ],
    卡: [
      card(1, "离火符特效验收", "不渡", "特效", "美术动效", "等你", { 来源: "拍板页", 可派: false, 截止: shift(2) }),
      card(2, "第三段地面贴图重画", "不渡", "特效", "美术动效", "进行中", { 已派: { 时间: new Date(today.getTime() - 12 * 60_000).toISOString(), 到: "不渡/特效", 单: "/x" } }),
      card(3, "存档读取后背包错位", "不渡", "总装", "BUG", "待办"),
      card(4, "共用规矩第二批清重复", "不渡", "—", "工具流程", "待办"),
      card(5, "战斗里伤害数字偶尔不显示", "永夜挽歌", "战斗", "BUG", "进行中", { 来源: "线页" }),
      card(6, "闪电附魔数值偏高", "永夜挽歌", "数值", "数值平衡", "待办", { 截止: shift(3) }),
      card(7, "掉率表要再核一遍", "僵尸列车", "玩法", "数值平衡", "等你", { 来源: "想法池" }),
      card(8, "商店页布局改版", "僵尸列车", "界面", "UI/UX", "待办"),
      card(9, "手机端字太小", "自走棋", "界面", "UI/UX", "等你", { 来源: "拍板页", 可派: false }),
      card(10, "TapTap 商店页素材", "自走棋", "宣发", "宣发", "待办", { 截止: shift(9) }),
      card(11, "CC Quota 任务看板", "工具间", "工具间", "工具流程", "进行中", { 来源: "接力" }),
      card(12, "做一个按钮长按手感的小工具", "不渡", "UI", "UI/UX", "想法", { 来源: "想法池" }),
      card(13, "战斗音效分层", "永夜挽歌", "战斗", "美术动效", "想法", { 来源: "想法池" }),
      card(14, "旧版动画清理", "永夜挽歌", "特效", "美术动效", "已完成", { 完成日: shift(-1) }),
      card(15, "知识库新卡入库", "工具间", "知识库", "工具流程", "已完成", { 完成日: shift(0) }),
    ],
    漏读: [],
  };
}
