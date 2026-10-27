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
} else if (windowLabel === "board" || window.location.hash === "#board") {
  // The task board is a normal titled window ("board"); `#board` lets a browser preview it in dev.
  document.documentElement.classList.add("board-window");
  void import("./components/BoardWindow").then(({ BoardWindow }) => render(<BoardWindow />));
} else if (windowLabel === "edge") {
  document.documentElement.classList.add("edge-window");
  void import("./components/EdgePanel").then(({ EdgePanel }) => render(<EdgePanel />));
} else {
  render(<App />);
}
