import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

const root = ReactDOM.createRoot(document.getElementById("root")!);
const render = (content: React.ReactNode) => root.render(<React.StrictMode>{content}</React.StrictMode>);
const designerMode = import.meta.env.DEV && new URLSearchParams(window.location.search).has("designer");
// The right-edge panel is a second native window ("edge") loading the same bundle.
type TauriInternals = { metadata?: { currentWindow?: { label?: string } } };
const windowLabel = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label;

if (designerMode) {
  void import("./components/DesignPlayground").then(({ DesignPlayground }) => render(<DesignPlayground />));
} else if (new URLSearchParams(window.location.search).has("edgepreview")) {
  // Browser preview of the sidebar with fixed data: `?edgepreview&drawer=half&view=calendar` (screenshots).
  document.documentElement.classList.add("edge-window");
  const search = new URLSearchParams(window.location.search);
  // `&w=220`: browsers refuse very narrow windows, so the panel itself is clamped to that width.
  if (search.has("w")) document.head.appendChild(Object.assign(document.createElement("style"), { textContent: `.edge-panel { width: ${Number(search.get("w"))}px !important; }` }));
  // `&dark`: a dark desk behind the translucent panel, like the real screen.
  if (search.has("dark")) document.head.appendChild(Object.assign(document.createElement("style"), { textContent: "html.edge-window, html.edge-window body { background: #1b1e24; }" }));
  void Promise.all([import("./components/EdgePanel"), import("./lib/bridge"), import("./lib/board")]).then(([{ EdgePanel }, bridge, { mockBoard }]) => {
    const now = new Date(2026, 9, 27, 14, 0, 0);
    const nowSeconds = Math.floor(now.getTime() / 1000);
    // `&projects`: the by-project sample with 总指挥台 (`&nolead` strips the mark = how it looked before); `&dark`.
    const projects = bridge.mockProjectWindowsReport(nowSeconds);
    if (search.has("nolead")) projects.windows = projects.windows.map(({ lead: _lead, ...item }) => item);
    const report = search.has("projects") ? projects : bridge.mockClaudeWindowsReport(nowSeconds);
    render(<EdgePanel preview={{ report, nowSeconds, sort: search.has("projects") ? "project" : undefined, dark: search.has("dark"), board: mockBoard(now), tab: search.get("tab") === "tasks" ? "tasks" : "quota", drawer: (search.get("drawer") as "closed" | "half" | "full" | null) ?? undefined, quotaOpen: search.has("quotaopen") ? true : undefined, quotaHidden: search.has("quotahidden") ? true : undefined, subsOpen: search.has("subsopen") || search.has("editsub") ? true : undefined, quota: { snapshots: bridge.mockProviderSnapshots(), extras: bridge.mockQuotaExtras(), manual: bridge.mockManualSubs(), openManualEditor: search.has("editsub") ? (search.get("editsub") ?? "") : undefined, descriptors: bridge.mockProviderDescriptors() }, machine: bridge.mockMachineStatus(), butler: bridge.mockButlerStatus() }} />);
  });
} else if (windowLabel === "edge") {
  document.documentElement.classList.add("edge-window");
  void import("./components/EdgePanel").then(({ EdgePanel }) => render(<EdgePanel />));
} else {
  render(<App />);
}
