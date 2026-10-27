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
  void Promise.all([import("./components/EdgePanel"), import("./lib/bridge"), import("./lib/board")]).then(([{ EdgePanel }, bridge, { mockBoard }]) => {
    const now = new Date(2026, 9, 27, 14, 0, 0);
    const nowSeconds = Math.floor(now.getTime() / 1000);
    render(<EdgePanel preview={{ report: bridge.mockClaudeWindowsReport(nowSeconds), nowSeconds, board: mockBoard(now), tab: search.get("tab") === "tasks" ? "tasks" : "quota", drawer: (search.get("drawer") as "closed" | "half" | "full" | null) ?? undefined, boardPicked: search.get("pick")?.split(",").filter(Boolean), boardView: (search.get("view") as "project" | "calendar" | "list" | null) ?? undefined, quota: { snapshots: bridge.mockProviderSnapshots(), extras: bridge.mockQuotaExtras(), descriptors: bridge.mockProviderDescriptors() }, machine: bridge.mockMachineStatus(), butler: bridge.mockButlerStatus() }} />);
  });
} else if (windowLabel === "edge") {
  document.documentElement.classList.add("edge-window");
  void import("./components/EdgePanel").then(({ EdgePanel }) => render(<EdgePanel />));
} else {
  render(<App />);
}
