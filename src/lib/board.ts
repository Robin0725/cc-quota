import type { BoardCard, BoardData } from "../types";

/** The sidebar re-reads the JSON this often; opening the tab also runs the collector once. */
export const BOARD_POLL_MS = 60_000;

export const isTodo = (card: BoardCard): boolean => card.状态 === "待办";
export const isWait = (card: BoardCard): boolean => card.状态 === "等你";
/** 知会: told only, nothing to do; not counted as a todo. */
export const isNotice = (card: BoardCard): boolean => card.状态 === "知会";

export interface ProjectRow {
  name: string;
  paused: boolean;
  /** 待办 cards (in-progress ones included). */
  todo: BoardCard[];
  /** 待办 cards nobody works on yet: what a launch would hand over. */
  fresh: BoardCard[];
  desk: boolean;
}

/** One row per project in display order (projects only seen on cards are appended). */
export function projectRows(data: BoardData | null | undefined): ProjectRow[] {
  if (!data) return [];
  const names = [...data.项目];
  for (const card of data.卡) if (card.项目 && !names.includes(card.项目)) names.push(card.项目);
  return names.map((name) => {
    const todo = data.卡.filter((card) => card.项目 === name && isTodo(card));
    return { name, paused: data.暂停.includes(name), todo, fresh: todo.filter((card) => !card.在办), desk: data.指挥台.some((desk) => desk.项目 === name) };
  });
}

/** Dock numbers: 待办 total, projects that have some, 在办 among them, 等你. */
export function boardSummary(data: BoardData | null | undefined): { todo: number; projects: number; doing: number; wait: number } {
  const rows = projectRows(data);
  return {
    todo: rows.reduce((sum, row) => sum + row.todo.length, 0),
    projects: rows.filter((row) => row.todo.length > 0).length,
    doing: rows.reduce((sum, row) => sum + row.todo.length - row.fresh.length, 0),
    wait: (data?.卡 ?? []).filter(isWait).length,
  };
}

export const pad2 = (value: number): string => String(value).padStart(2, "0");
export const dayKeyOf = (date: Date): string => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

/** 「3 分钟前」-style age of an ISO time; empty when it cannot be read. */
export function agoText(value: string | undefined | null, now: Date, language: "zh-CN" | "en"): string {
  const at = value ? new Date(value).getTime() : Number.NaN;
  if (Number.isNaN(at)) return "";
  const minutes = Math.max(0, Math.round((now.getTime() - at) / 60_000));
  const [count, unit] = minutes < 1 ? [0, "now"] : minutes < 60 ? [minutes, "m"] : minutes < 1440 ? [Math.round(minutes / 60), "h"] : [Math.round(minutes / 1440), "d"];
  if (language === "en") return unit === "now" ? "just now" : `${count}${unit} ago`;
  return unit === "now" ? "刚刚" : `${count} ${unit === "m" ? "分钟" : unit === "h" ? "小时" : "天"}前`;
}

/** Designer / dev mock: doing, waiting, paused, empty project and an open desk, for the preview and tests. */
export function mockBoard(today: Date = new Date()): BoardData {
  const shift = (days: number): string => dayKeyOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() + days));
  const card = (n: number, 标题: string, 项目: string, 线: string, 状态: string, extra: Partial<BoardCard> = {}): BoardCard => ({
    id: `mock:${n}`, 标题, 项目, 线, 状态, 来源: 状态 === "等你" ? "拍板页" : "转交单", 日期: shift(-(n % 6)), 路径: "/Users/robin/Documents/工具间/线页.md", ...extra,
  });
  const doing = { 时间: new Date(today.getTime() - 12 * 60_000).toISOString(), 到: "不渡/总装", 单: "/x" };
  return {
    生成时间: today.toISOString(),
    项目: ["不渡", "永夜挽歌", "僵尸列车", "自走棋", "九幽夜巡", "工具间"],
    暂停: ["九幽夜巡"],
    卡: [
      card(1, "存档读取后背包错位", "不渡", "总装", "待办", { 在办: doing }),
      card(2, "共用规矩第二批清重复", "不渡", "—", "待办"),
      card(3, "第三段地面贴图重画", "不渡", "特效", "待办"),
      card(4, "闪电附魔数值偏高", "永夜挽歌", "数值", "待办"),
      card(5, "战斗里伤害数字偶尔不显示", "永夜挽歌", "战斗", "待办"),
      card(6, "商店页布局改版", "僵尸列车", "界面", "待办"),
      card(7, "TapTap 商店页素材", "自走棋", "宣发", "待办"),
      card(8, "手机端字太小", "自走棋", "界面", "待办"),
      card(9, "旧版节点清理", "九幽夜巡", "美术", "待办"),
      card(13, "知会：互动批代改点穿判定", "僵尸列车", "玩法", "知会"),
      card(14, "知会：画风改国潮，配方待重审", "不渡", "光影", "知会"),
      card(10, "离火符特效验收", "不渡", "特效", "等你"),
      card(11, "掉率表要再核一遍", "僵尸列车", "玩法", "等你"),
      card(12, "手机端按钮尺寸拍板", "自走棋", "界面", "等你"),
    ],
    指挥台: [{ 项目: "工具间", tty: "/dev/ttys001" }],
    漏读: [],
  };
}
