/**
 * A provider's stable id. Deliberately `string`, not a literal union: the registry lives in Rust
 * and the front end must never enumerate ids (`=== "codex"`), or adding a provider means editing
 * every switch that ever grew one.
 */
export type ProviderId = string;

/**
 * Presentation for one provider, defined once in the Rust `ProviderDescriptor` and pushed down.
 * Keeping abbreviation and accent colour on this side of the wire is what stops the tray bitmap
 * and the CSS from drifting apart.
 */
export interface ProviderDescriptorDto {
  id: string;
  displayName: string;
  abbreviation: string;
  accentHex: string;
}
export type SnapshotStatus = "ok" | "stale" | "loading" | "unavailable" | "signed_out";
export type Language = "zh-CN" | "en";

export interface UsageWindow {
  remainingPercent: number;
  resetsAt: string | null;
  windowSeconds: number;
}

/** A quota bucket scoped to one model, labelled by whatever name the API reports. */
export interface ScopedWindow {
  label: string;
  remainingPercent: number;
  resetsAt: string | null;
}

export interface ProviderSnapshot {
  provider: ProviderId;
  displayName: string;
  plan: string | null;
  shortWindow: UsageWindow | null;
  weeklyWindow: UsageWindow | null;
  scopedWindows?: ScopedWindow[];
  resetCredits: number | null;
  resetCreditExpiresAt?: string[];
  updatedAt: string;
  status: SnapshotStatus;
  message: string | null;
}

export interface WidgetPreferences {
  locked: boolean;
  alwaysOnTop: boolean;
  widgetVisible: boolean;
  pinnedProvider: ProviderId | null;
  autoRotateSeconds: number;
  language: Language;
}

/** Read-only "this Mac" status from `get_machine_status`. `null` fields mean that probe failed. */
export type UnityKind = "build" | "script" | "editor";

export interface UnityProcess {
  pid: number;
  project: string | null;
  kind: UnityKind;
  method: string | null;
  elapsedSeconds: number;
  memoryBytes: number;
}

export interface MachineStatus {
  memoryUsedPercent: number | null;
  disk: { freeBytes: number; totalBytes: number } | null;
  unity: UnityProcess[] | null;
}

/** Disk butler summary from `get_butler_status` (src-tauri/src/butler.rs); every field may be absent. */
export interface ButlerStatus {
  time?: number | null;
  /** "列" = dry run (lists only), "删" = real cleaning. */
  mode?: string | null;
  tight?: boolean | null;
  freeBeforeG?: number | null;
  freeAfterG?: number | null;
  cleanableG?: number | null;
  cleanedG?: number | null;
  alerts?: { project?: string | null; path?: string | null; growG?: number | null }[];
  topGrowth?: { path?: string | null; sizeG?: number | null; growG?: number | null }[];
  reportPath?: string | null;
  running?: boolean;
  ageSeconds?: number | null;
}

/** One live Claude Code terminal from `get_claude_windows` (see src-tauri/src/claude_windows.rs). */
export type ClaudeWindowState = "needsYou" | "approval" | "external" | "working" | "idle" | "unknown";

/** What an "external" (后台) window waits on; 子代理/命令 = no more specific tag. */
export type ExternalTag = "打包" | "建模" | "出图" | "Unity" | "Kimi" | "Codex" | "子代理" | "命令";

/** One background job under a window (subagent or long-running shell command). */
export interface BgJob {
  kind: ExternalTag;
  /** Unix seconds it started. */
  since: number;
  /** Unix seconds of the last sign of life; null when unknown. */
  lastActive: number | null;
  health: "ok" | "quiet";
}

/** While "external": ok, a job went silent (quiet), or the jobs vanished unanswered (gone). */
export type BgHealth = "ok" | "quiet" | "gone";

export interface ClaudeWindow {
  tty: string;
  /** Project id from 线表.json whose folder holds this window's cwd; null/missing = none. */
  project?: string | null;
  /** That project's position in 线表.json (group order). */
  projectRank?: number | null;
  /** The project's own 总指挥台 (not its split or sent-out windows): first in its group, raised. */
  lead?: boolean;
  pid: number;
  /** Which CLI runs in this terminal; missing means Claude (older builds). */
  agent?: "claude" | "codex";
  name: string;
  state: ClaudeWindowState;
  /** Unix seconds the current state began; `null` when idle was only inferred. */
  since: number | null;
  /** Running subagents + long-running shells under this window. */
  background: number;
  /** For "external": what it waits on. */
  external: ExternalTag | null;
  /** Background jobs under this window (older builds omit it). */
  jobs?: BgJob[];
  /** Health of the background work while "external". */
  bgHealth?: BgHealth | null;
  /** First 40 characters of the user's last instruction to this window. */
  lastPrompt: string | null;
}

/** Machine-wide long jobs, whoever started them. */
export interface MachineJobs {
  unity: number;
  codex: number;
}

export interface ClaudeWindowsReport {
  windows: ClaudeWindow[];
  machine: MachineJobs;
}

/** Read-only Codex session snapshot. A session can outlive its terminal window. */
export interface CodexSession {
  id: string;
  name: string;
  cwd: string;
  state: "working" | "idle" | "needsYou" | "approval" | "unknown";
  since: number | null;
  lastPrompt: string | null;
  jobs: { kind: "子代理" | "执行中命令"; name: string; state: string }[];
  detailsAvailable: boolean;
}

export interface CodexSessionsReport {
  status: "ok" | "unavailable" | "partial";
  updatedAt: number | null;
  sessions: CodexSession[];
  message: string | null;
}

/** Result codes of `focus_terminal_tab`. */
export type FocusTabResult = "ok" | "notfound" | "notrunning" | "denied" | "failed";

/** Relay ("中转站") balance; see src-tauri/src/relay.rs. Relays have no 5h/weekly windows. */
export interface RelayBalance {
  remaining: number;
  unit: string;
}

/** Daily spending cap of a relay plan: today's remaining, the cap, and the next reset (inferred). */
export interface RelayDaily {
  remaining: number;
  limit: number;
  unit: string;
  resetsAt: string | null;
}

export interface RelaySnapshot {
  id: string;
  displayName: string;
  plan: string | null;
  balance: RelayBalance | null;
  isActive: boolean | null;
  daily?: RelayDaily | null;
  /** Expiry the relay reported itself. */
  expiresAt: string | null;
  status: "ok" | "stale" | "unavailable" | "not_configured";
  updatedAt: string;
  message: string | null;
}

export type ExpirySource = "manual" | "auto";

export interface ExpiryInfo {
  expiresAt: string | null;
  source: ExpirySource | null;
}

/** A hand-entered subscription (`manual-subscriptions.json`). Dates are `YYYY-MM-DD`. */
export interface ManualSub {
  id: string;
  name: string;
  startDate: string;
  endDate: string | null;
  /** Renews on the start day of every month; `endDate` is then ignored. */
  monthly: boolean;
  note: string | null;
}

/** `get_quota_extras`: relays plus the resolved subscription expiry for every source id. */
export interface QuotaExtras {
  relays: RelaySnapshot[];
  expiry: Record<string, ExpiryInfo>;
}

/** One card of the task board (`看板.json`, written by `工具间/看板/看板.py`). */
export interface BoardCard {
  id: string;
  标题: string;
  项目: string;
  线: string;
  /** 待办 or 等你 (a decision page card: only to look at). */
  状态: string;
  来源: string;
  日期: string | null;
  路径: string | null;
  /** Set while a command desk is already working on the card. */
  在办?: { 时间: string; 到: string; 单: string } | null;
}

/** A live command-desk window of one project. */
export interface BoardDesk {
  项目: string;
  tty: string;
}

export interface BoardData {
  生成时间: string;
  /** Display order of the projects. */
  项目: string[];
  /** Paused projects start unticked. */
  暂停: string[];
  卡: BoardCard[];
  指挥台: BoardDesk[];
  漏读: string[];
}

/** `get_board` result: the parsed file (or null) plus how the refresh went. */
export interface BoardResult {
  data: BoardData | null;
  scriptMissing: boolean;
  runFailed: boolean;
}

/** `run_board_action` result: the last JSON line `派.py` printed. */
export interface BoardActionResult {
  ok: boolean;
  msg: string;
}
