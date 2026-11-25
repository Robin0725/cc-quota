import { useState } from "react";
import originalOrbReference from "../../docs/images/quota-orb.png";
import type { CSSProperties } from "react";
import { BASE_PANEL_HEIGHT, mockButlerStatus, mockClaudeWindows, mockClaudeWindowsReport, mockDurationWindows, mockMachineStatus, mockMachineStatusAlert, mockProviderDescriptors, mockGemini, mockProviderSnapshots, mockQuotaExtras } from "../lib/bridge";
import { machineSectionHeight, orbBadge } from "../lib/machine";
import { compactWindowSize, orbBoxSize, stripLayout, type OrbSize, type StripSize, type WindowsMode } from "../lib/windows";
import type { ClaudeWindow, Language, MachineJobs, MachineStatus, ProviderSnapshot } from "../types";
import { EdgePanel, type QuotaLook, type WorkingLook } from "./EdgePanel";
import { OrbBox } from "./OrbBox";
import { ClaudeWindowsStrip } from "./ClaudeWindowsStrip";
import { QuotaDetails, QuotaOrb, relaySectionHeight, type ProviderDescriptorMap } from "./QuotaCard";

const descriptors = mockProviderDescriptors();
const descriptorMap: ProviderDescriptorMap = Object.fromEntries(descriptors.map((item) => [item.id, item]));
const [codex] = mockProviderSnapshots();

const weeklyCodex: ProviderSnapshot = { ...codex, shortWindow: null, weeklyWindow: { ...codex.weeklyWindow!, remainingPercent: 42 } };

// The panel preview shows every mock provider, Claude's scoped `Fable` bucket included, so the
// tallest layout the panel has to survive is the one on screen by default.
const panelSnapshots = mockProviderSnapshots();

// "This Mac": two Unity processes by default; the alert modes add tight memory and a nearly full
// disk so the red badge and red bars can be judged on screen.
const machineNormal = mockMachineStatus();
const machineAlert = mockMachineStatusAlert();
const machineAlertNoUnity = { ...mockMachineStatusAlert(), unity: [] };

// Rail previews: memory used % and free disk GB per state (disk total ~460 GB).
const railStates: Array<{ value: string; label: string; mem: number; freeGb: number }> = [
  { value: "rails-calm", label: "轨·平静", mem: 46, freeGb: 61 },
  { value: "rails-mem75", label: "轨·内存75", mem: 75, freeGb: 61 },
  { value: "rails-mem85", label: "轨·内存85", mem: 85, freeGb: 61 },
  { value: "rails-mem95", label: "轨·内存95", mem: 95, freeGb: 61 },
  { value: "rails-disk40", label: "轨·硬盘40G", mem: 46, freeGb: 40 },
  { value: "rails-disk20", label: "轨·硬盘20G", mem: 46, freeGb: 20 },
  { value: "rails-disk8", label: "轨·硬盘8G", mem: 46, freeGb: 8 },
  { value: "rails-both", label: "轨·双危急", mem: 99, freeGb: 3 },
  { value: "rails-none", label: "轨·无数据", mem: -1, freeGb: -1 },
];
const railMachine = (state: (typeof railStates)[number]): MachineStatus | null =>
  state.mem < 0 ? null : { ...mockMachineStatus(), memoryUsedPercent: state.mem, disk: { freeBytes: state.freeGb * 1e9, totalBytes: 460e9 }, unity: [] };

// Claude windows strip previews: nine mixed windows (what the real machine runs), none at all,
// both display modes, the idle rows expanded, a hovered dot, a failed tab switch, English, the
// three orb sizes, a hand-resized list that scrolls, and the right-edge panel (light/dark/empty).
type WindowPreview = {
  value: string; label: string; mode: WindowsMode; windows: ClaudeWindow[]; idleOpen?: boolean; hovered?: string;
  message?: string; language?: Language; orb?: OrbSize; size?: StripSize; machine?: MachineJobs;
};
const nine = () => mockClaudeWindows();
const windowStates: WindowPreview[] = [
  { value: "windows-dots", label: "窗口·圆点9", mode: "dots", windows: nine() },
  { value: "windows-dots-hover", label: "窗口·悬停", mode: "dots", windows: nine(), hovered: "ttys000" },
  { value: "windows-dots-few", label: "窗口·圆点3", mode: "dots", windows: nine().filter((item) => ["ttys007", "ttys005", "ttys001"].includes(item.tty)), machine: { unity: 0, codex: 0 } },
  { value: "windows-list", label: "窗口·列表", mode: "list", windows: nine() },
  { value: "windows-list-open", label: "窗口·列表展开空闲", mode: "list", windows: nine(), idleOpen: true },
  { value: "windows-denied", label: "窗口·没授权", mode: "dots", windows: nine(), message: "需允许控制终端" },
  { value: "windows-list-en", label: "窗口·English", mode: "list", windows: nine(), language: "en" },
  { value: "windows-0", label: "窗口·0个", mode: "dots", windows: [] },
  { value: "orb-small", label: "球·小", mode: "dots", windows: nine(), orb: "small" },
  { value: "orb-large", label: "球·大", mode: "list", windows: nine(), orb: "large" },
  { value: "strip-resized", label: "列表·拖小(滚动)", mode: "list", windows: nine(), size: { width: 150, height: 96 } },
  { value: "strip-wide-dots", label: "圆点·拖宽", mode: "dots", windows: nine(), size: { width: 230, height: 60 } },
];

function CompactPreview({ state, snapshot, machine }: { state: WindowPreview; snapshot: ProviderSnapshot | null; machine: MachineStatus | null }) {
  const [mode, setMode] = useState<WindowsMode>(state.mode);
  const [idleOpen, setIdleOpen] = useState(state.idleOpen ?? false);
  const [size, setSize] = useState<StripSize>(state.size ?? null);
  const language = state.language ?? "zh-CN";
  const orbSize = state.orb ?? "medium";
  const jobs = state.machine ?? { unity: 1, codex: 2 };
  const strip = stripLayout(state.windows, mode, idleOpen, jobs.unity > 0 || jobs.codex > 0, size);
  const frame = compactWindowSize(orbBoxSize(orbSize), strip);
  return (
    <div className="design-compact-frame" style={{ width: `${frame.width}px`, height: `${frame.height}px` }}>
      <div className="compact-widget">
        <OrbBox size={orbSize}>
          <QuotaOrb snapshot={snapshot} language={language} descriptors={descriptorMap} badge={orbBadge(machine)} machine={machine} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />
        </OrbBox>
        {strip ? <ClaudeWindowsStrip windows={state.windows} machine={jobs} layout={strip} onResize={(next) => setSize(next)} nowSeconds={Math.floor(Date.now() / 1000)} language={language} mode={mode} onModeChange={setMode} idleOpen={idleOpen} onIdleOpenChange={setIdleOpen} onActivate={() => undefined} onDrag={() => undefined} message={state.message ?? null} initialHovered={state.hovered ?? null} /> : null}
      </div>
    </div>
  );
}

const edgeStates: Array<{ value: string; label: string; dark?: boolean; empty?: boolean; message?: string; pinned?: boolean; away?: boolean; tiers?: boolean }> = [
  { value: "edge", label: "边栏·浅色", tiers: true },
  { value: "edge-pinned-away", label: "边栏·固定+外出", pinned: true, away: true },
  { value: "edge-dark", label: "边栏·深色", dark: true, tiers: true },
  { value: "edge-empty", label: "边栏·没窗口", empty: true },
  { value: "edge-denied", label: "边栏·没授权", message: "需允许控制终端" },
];

// Modes are generated from the registry, so a new provider shows up in the playground switcher
// without anyone remembering to add a case here.
type PreviewMode = string;
const providerModes = descriptors.map((item) => ({ value: item.id, label: `${item.displayName} · 5H` }));
const modes: Array<{ value: PreviewMode; label: string }> = [
  ...providerModes,
  { value: "weekly", label: `${descriptors[0]?.displayName ?? ""} · 周额度` },
  { value: "empty", label: "暂无额度" },
  { value: "details", label: "展开面板" },
  { value: "machine-alert", label: "本机预警" },
  { value: "machine-alert-idle", label: "预警·无 Unity" },
  ...railStates.map((item) => ({ value: item.value, label: item.label })),
  ...windowStates.map((item) => ({ value: item.value, label: item.label })),
  ...edgeStates.map((item) => ({ value: item.value, label: item.label })),
  { value: "compare", label: "旧版对照" },
];

const snapshotsByProvider = new Map(mockProviderSnapshots().map((item) => [item.provider, item]));

function initialMode(): PreviewMode {
  const mode = new URLSearchParams(window.location.search).get("mode");
  return modes.some((item) => item.value === mode) ? mode! : modes[0].value;
}

export function DesignPlayground() {
  const [mode, setMode] = useState<PreviewMode>(() => initialMode());
  const search = new URLSearchParams(window.location.search);
  const screenshotMode = search.has("shot");
  const isAlertMode = mode === "machine-alert" || mode === "machine-alert-idle";
  const railState = railStates.find((item) => item.value === mode);
  const machine = railState ? railMachine(railState) : mode === "machine-alert" ? machineAlert : mode === "machine-alert-idle" ? machineAlertNoUnity : machineNormal;
  const snapshot = mode === "weekly" ? weeklyCodex : isAlertMode || railState ? codex : snapshotsByProvider.get(mode) ?? null;
  const gem = search.get("gem") as "ok" | "low" | "unknown" | null;
  const extras = { ...mockQuotaExtras(), gemini: gem ? mockGemini(gem) : null };
  const panel = (
    <div className="design-panel-frame" style={{ "--panel-height": `${BASE_PANEL_HEIGHT + machineSectionHeight(machine) + relaySectionHeight(extras)}px` } as CSSProperties}>
      <QuotaDetails snapshots={panelSnapshots} language="zh-CN" descriptors={descriptorMap} machine={machine} extras={extras} onSetExpiry={() => undefined} onDrag={() => undefined} onToggleExpanded={() => undefined} />
    </div>
  );
  const orb = (
    <div className="design-orb-frame">
      <QuotaOrb snapshot={snapshot} language="zh-CN" descriptors={descriptorMap} badge={orbBadge(machine)} machine={machine} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />
    </div>
  );
  const windowState = windowStates.find((item) => item.value === mode);
  const edgeState = edgeStates.find((item) => item.value === mode);
  const preview = edgeState
    ? (
      <div className={`design-edge-frame${edgeState.dark ? " design-edge-frame--dark" : ""}`}>
        <EdgePanel key={edgeState.value} preview={{ left: search.has("left"), report: edgeState.empty ? { windows: [], machine: { unity: 0, codex: 0 } } : edgeState.tiers ? { ...mockClaudeWindowsReport(), windows: [...mockClaudeWindowsReport().windows, ...mockDurationWindows()] } : mockClaudeWindowsReport(), nowSeconds: Math.floor(Date.now() / 1000), dark: edgeState.dark, message: edgeState.message, pinned: edgeState.pinned, away: edgeState.away, quota: { snapshots: mockProviderSnapshots(), extras, descriptors: mockProviderDescriptors() }, quotaLook: (search.get("ql") as QuotaLook | null) ?? undefined, workingLook: (search.get("wl") as WorkingLook | null) ?? undefined, externalLook: (search.get("xl") as WorkingLook | null) ?? undefined, machine: search.has("alert") ? mockMachineStatusAlert() : mockMachineStatus(), machineOpen: search.has("mopen"), butler: mockButlerStatus() }} />
      </div>
    )
    : windowState
    ? <CompactPreview key={windowState.value} state={windowState} snapshot={codex} machine={machineNormal} />
    : mode === "details"
    ? panel
    : isAlertMode ? <div className="design-pair">{orb}{panel}</div> : orb;

  if (mode === "compare") {
    return (
      <div className="comparison-stage">
        <figure><figcaption>旧版原图</figcaption><img src={originalOrbReference} alt="旧版单百分比悬浮窗" /></figure>
        <figure><figcaption>当前实现</figcaption><div className="comparison-canvas"><div className="comparison-orb"><QuotaOrb snapshot={codex} language="zh-CN" descriptors={descriptorMap} machine={machineNormal} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} /></div></div></figure>
      </div>
    );
  }

  if (screenshotMode) return <div className="screenshot-stage">{preview}</div>;

  return (
    <div className="design-workbench">
      <section className="design-stage">
        <nav className="design-preview-switch" aria-label="CC visual preview">
          {modes.map((item) => <button type="button" key={item.value} className={mode === item.value ? "is-active" : ""} onClick={() => setMode(item.value)}>{item.label}</button>)}
        </nav>
        {preview}
      </section>
      <aside className="design-controls">
        <p className="design-kicker">CC / SIMPLE QUOTA</p>
        <h1>一个窗，一个数</h1>
        <p>固定 100 × 100 透明窗口；只显示当前服务的一项额度。前台是 Codex 时显示 Codex，其余应用显示 Claude。</p>
        <p>Codex 使用冷蓝雾面，Claude 使用暖橙雾面。无展开、无液体、无莫比乌斯、无复杂材质动画。</p>
      </aside>
    </div>
  );
}
