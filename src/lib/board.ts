import type { BoardCard, BoardData } from "../types";

export type BoardView = "status" | "list" | "calendar";
export type BoardSortKey = "标题" | "项目" | "线" | "类别" | "状态" | "来源" | "日期" | "截止";
export const BOARD_POLL_MS = 5 * 60_000;
/** The status that starts folded in the status view. */
export const DONE_STATUS = "已完成";

/** Category colours (tag, column tint). Unknown categories fall back to grey. */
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

/** 「等你 N · 待办 N · 进行中 N」 for the sidebar row. */
export function boardCounts(data: BoardData | null | undefined): { waiting: number; todo: number; doing: number } {
  const count = (status: string) => (data?.卡 ?? []).filter((card) => card.状态 === status).length;
  return { waiting: count("等你"), todo: count("待办"), doing: count("进行中") };
}

/** Project chips (empty set = all) and the search box (title, line, summary), both applied together. */
export function filterCards(cards: BoardCard[], projects: ReadonlySet<string>, query: string): BoardCard[] {
  const needle = query.trim().toLowerCase();
  return cards.filter((card) => {
    if (projects.size > 0 && !projects.has(card.项目)) return false;
    if (!needle) return true;
    return [card.标题, card.线, card.摘要, card.项目].some((field) => (field ?? "").toLowerCase().includes(needle));
  });
}

/** Cards of one category, split by status in the board's status order; empty groups are kept. */
export function groupByStatus(cards: BoardCard[], statuses: string[]): { status: string; cards: BoardCard[] }[] {
  return statuses.map((status) => ({ status, cards: cards.filter((card) => card.状态 === status) }));
}

export function sortCards(cards: BoardCard[], key: BoardSortKey, ascending: boolean, statuses: string[] = []): BoardCard[] {
  const rank = (card: BoardCard): string | number => {
    if (key === "状态") { const index = statuses.indexOf(card.状态); return index === -1 ? statuses.length : index; }
    return card[key] ?? "";
  };
  const sign = ascending ? 1 : -1;
  return [...cards].sort((a, b) => {
    const left = rank(a);
    const right = rank(b);
    // Empty dates sink to the bottom whichever way it sorts.
    if (left === "" && right !== "") return 1;
    if (right === "" && left !== "") return -1;
    return (left < right ? -1 : left > right ? 1 : 0) * sign;
  });
}

export type CalendarKind = "due" | "done" | "date";

/** The day a card sits on: 截止 first (red), then 完成日 (grey), else 日期. */
export function cardDay(card: BoardCard): { day: string; kind: CalendarKind } | null {
  if (card.截止) return { day: card.截止, kind: "due" };
  if (card.完成日) return { day: card.完成日, kind: "done" };
  if (card.日期) return { day: card.日期, kind: "date" };
  return null;
}

export const pad2 = (value: number): string => String(value).padStart(2, "0");
export const dayKey = (year: number, month: number, day: number): string => `${year}-${pad2(month + 1)}-${pad2(day)}`;

/** Weeks (Monday first) covering `month` (0-based); days outside the month are flagged. */
export function monthGrid(year: number, month: number): { key: string; day: number; inMonth: boolean }[][] {
  const first = new Date(year, month, 1);
  const offset = (first.getDay() + 6) % 7;
  const total = Math.ceil((offset + new Date(year, month + 1, 0).getDate()) / 7) * 7;
  const weeks: { key: string; day: number; inMonth: boolean }[][] = [];
  for (let index = 0; index < total; index += 1) {
    const date = new Date(year, month, 1 - offset + index);
    const cell = { key: dayKey(date.getFullYear(), date.getMonth(), date.getDate()), day: date.getDate(), inMonth: date.getMonth() === month };
    if (index % 7 === 0) weeks.push([]);
    weeks[weeks.length - 1].push(cell);
  }
  return weeks;
}

export function cardsByDay(cards: BoardCard[]): Map<string, BoardCard[]> {
  const map = new Map<string, BoardCard[]>();
  for (const card of cards) {
    const placed = cardDay(card);
    if (!placed) continue;
    map.set(placed.day, [...(map.get(placed.day) ?? []), card]);
  }
  return map;
}

/** 「10-27 18:30」 from the ISO generation time; the raw text when it cannot be read. */
export function generatedText(value: string | null | undefined): string {
  if (!value) return "—";
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  return `${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
}

/** Designer / dev mock: 20 cards across every category, status and project. */
export function mockBoard(today: Date = new Date()): BoardData {
  const shift = (days: number): string => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days);
    return dayKey(date.getFullYear(), date.getMonth(), date.getDate());
  };
  const base = { 来源: "转交单", 完成日: null, 截止: null, 路径: "/Users/robin/Documents/工具间/线页.md" };
  const card = (n: number, 标题: string, 项目: string, 线: string, 类别: string, 状态: string, extra: Partial<BoardCard> = {}): BoardCard => ({
    id: `mock:${n}`, 标题, 项目, 线, 类别, 状态, 日期: shift(-(n % 9)), 摘要: `${项目}/${线} · ${标题}的一两句说明`, ...base, ...extra,
  });
  return {
    生成时间: today.toISOString(),
    类别: ["BUG", "数值平衡", "UI/UX", "美术动效", "剧情文案", "开发", "宣发", "工具流程"],
    状态: ["等你", "进行中", "待办", "已完成"],
    项目: ["不渡", "永夜挽歌", "僵尸列车", "自走棋", "九幽夜巡", "工具间"],
    卡: [
      card(1, "报修：汇报已发送但 Codex 未唤醒", "工具间", "工具间", "BUG", "待办"),
      card(2, "战斗里伤害数字偶尔不显示", "永夜挽歌", "战斗", "BUG", "进行中", { 来源: "线页" }),
      card(3, "存档读取后背包错位", "不渡", "总装", "BUG", "已完成", { 完成日: shift(-2) }),
      card(4, "闪电附魔数值偏高", "永夜挽歌", "数值", "数值平衡", "待办", { 截止: shift(3) }),
      card(5, "掉率表要再核一遍", "僵尸列车", "玩法", "数值平衡", "等你", { 来源: "想法池" }),
      card(6, "手机端字太小", "自走棋", "界面", "UI/UX", "等你", { 来源: "拍板页", 截止: shift(1) }),
      card(7, "商店页布局改版", "僵尸列车", "界面", "UI/UX", "进行中"),
      card(8, "背包按钮手感", "不渡", "UI", "UI/UX", "待办"),
      card(9, "第三段地面贴图重画", "不渡", "宫殿", "美术动效", "进行中", { 来源: "接力" }),
      card(10, "离火符特效验收", "不渡", "特效", "美术动效", "等你", { 截止: shift(5) }),
      card(11, "立绘第二版", "九幽夜巡", "美术", "美术动效", "待办"),
      card(12, "旧版动画清理", "永夜挽歌", "特效", "美术动效", "已完成", { 完成日: shift(-1) }),
      card(13, "第三章台词润色", "不渡", "剧情", "剧情文案", "进行中"),
      card(14, "道具文案精简", "僵尸列车", "文案", "剧情文案", "待办"),
      card(15, "遗物升级系统", "自走棋", "开发", "开发", "进行中", { 来源: "线页" }),
      card(16, "构筑深度", "自走棋", "开发", "开发", "待办"),
      card(17, "商店抽卡机", "永夜挽歌", "总装", "开发", "已完成", { 完成日: shift(-4) }),
      card(18, "TapTap 商店页素材", "自走棋", "宣发", "宣发", "待办", { 截止: shift(9) }),
      card(19, "CC Quota 任务看板", "工具间", "工具间", "工具流程", "进行中", { 来源: "接力" }),
      card(20, "知识库新卡入库", "工具间", "知识库", "工具流程", "已完成", { 完成日: shift(0) }),
    ],
    漏读: ["僵尸列车：没找到线页「挂着的事」", "自走棋：没找到线页「挂着的事」"],
  };
}
